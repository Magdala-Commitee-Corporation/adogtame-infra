/// <reference path="./.sst/platform/config.d.ts" />

/**
 * Adogtame edge infrastructure (ADO-13).
 *
 * - One CloudFront distribution (Router) per stage with its own domain.
 * - WAF defined but disabled to keep costs at zero (ENABLE_WAF). Once enabled,
 *   it only applies to the `prod` stage (I0.2 decision, cost).
 * - Public photo bucket served by CloudFront under `/fotos`; temporary uploads
 *   under `tmp/` expire after 1 day.
 * - One SNS topic per publishing service (Auth, Dogs, Requests). Each
 *   microservice owns its queues and subscribes to these topics.
 * - `/api/<service>` routes to each microservice HTTP API, so the web app
 *   and the API share the same domain (HttpOnly session cookie).
 * - One Aurora Serverless v2 PostgreSQL cluster (ADO-14) that holds one
 *   database per service (`auth`, `dogs`). It scales to 0 ACU and pauses
 *   after 5 minutes without connections, so it only costs storage while idle.
 *   Functions reach it through the Data API, so none of them runs in a VPC.
 */

const ROOT_DOMAIN = "vieerr.xyz";
const SERVICES = ["auth", "dogs", "requests", "recommendation"] as const;
const PUBLISHERS = ["Auth", "Dogs", "Requests"] as const;

// WAF costs about USD 9/month. Disabled until the project review needs it.
// Set to true to enable it on the `prod` stage (RNF-23).
const ENABLE_WAF = false;

// Stages that have the Aurora cluster. `prod` is added when it is needed
// (adog_ARCH.md §3.6). Removing a stage from this list deletes its cluster;
// it can be recreated with `sst deploy`, `npm run db:bootstrap` and the
// migrations of each service.
const DATABASE_STAGES = ["dev"];

// SES identity (ADO-16). A domain identity is unique per AWS account, so the
// `dev` stage owns it and the other stages only publish its (deterministic) ARN.
// The account is in the SES sandbox: real delivery only to verified addresses.
const EMAIL_DOMAIN = `adogtame.${ROOT_DOMAIN}`;
const EMAIL_SENDER = `no-reply@${EMAIL_DOMAIN}`;
const EMAIL_OWNER_STAGE = "dev";

export default $config({
  app(input) {
    return {
      name: "adogtame-infra",
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
      providers: {
        aws: { profile: process.env.CI ? undefined : "bier-personal", region: "us-east-1" },
      },
    };
  },
  async run() {
    const isProd = $app.stage === "prod";
    const base = isProd ? `adogtame.${ROOT_DOMAIN}` : `${$app.stage}.adogtame.${ROOT_DOMAIN}`;

    const photos = new sst.aws.Bucket("Photos", {
      access: "cloudfront",
      // Photos are uploaded first under tmp/ and moved when the dog is created.
      lifecycle: [{ id: "expire-temporary-uploads", prefix: "tmp/", expiresIn: "1 day" }],
    });

    const router = new sst.aws.Router("Edge", {
      domain: { name: base, dns: sst.aws.dns() },
      // RNF-23: block IPs above 500 requests in 5 minutes, plus AWS managed rules.
      waf: ENABLE_WAF && isProd ? { rateLimitPerIp: 500 } : undefined,
      transform: {
        // CloudFront caches 4xx/5xx answers for 10 s by default, keyed by path only: one user's 401/404 (for
        // example "do the test first") was served to the next request, even of another user. TTL 0 for all.
        cdn: (args) => {
          args.customErrorResponses = [400, 403, 404, 405, 409, 414, 416, 429, 500, 501, 502, 503, 504].map((errorCode) => ({
            errorCode,
            errorCachingMinTtl: 0,
          }));
        },
        // RNF-23 asks for 429 instead of the default 403 on rate limiting.
        waf: (args) => {
          args.rules = $output(args.rules).apply((rules) =>
            (rules ?? []).map((rule) =>
              rule.name === "RateLimitPerIP"
                ? { ...rule, action: { block: { customResponse: { responseCode: 429 } } } }
                : rule,
            ),
          );
        },
      },
    });

    router.routeBucket("/fotos", photos, {
      rewrite: { regex: "^/fotos/(.*)$", to: "/$1" },
    });

    for (const service of SERVICES) {
      router.route(`/api/${service}`, `https://${service}-api.${base}`, {
        rewrite: { regex: `^/api/${service}/?(.*)$`, to: "/$1" },
      });
    }

    // Shared values that the other Adogtame apps read from SSM.
    new aws.ssm.Parameter("RouterDistributionId", {
      name: `/adogtame/${$app.stage}/router-distribution-id`,
      type: "String",
      value: router.distributionID,
    });
    new aws.ssm.Parameter("PhotosBucketName", {
      name: `/adogtame/${$app.stage}/photos-bucket-name`,
      type: "String",
      value: photos.name,
    });

    // Event topics (adog_ARCH.md §4.2). Messages carry a `tipo` attribute that
    // consumers use in their subscription filters.
    const topics: Record<string, string | $util.Output<string>> = {};
    for (const publisher of PUBLISHERS) {
      const topic = new sst.aws.SnsTopic(`${publisher}Events`);
      new aws.ssm.Parameter(`${publisher}EventsTopicArn`, {
        name: `/adogtame/${$app.stage}/topics/${publisher.toLowerCase()}-events-arn`,
        type: "String",
        value: topic.arn,
      });
      topics[`${publisher.toLowerCase()}EventsTopic`] = topic.arn;
    }

    // Email (adog_ARCH.md §3.5): domain identity with DKIM records in Route 53.
    let emailIdentityArn: string | $util.Output<string>;
    if ($app.stage === EMAIL_OWNER_STAGE) {
      const email = new sst.aws.Email("Email", { sender: EMAIL_DOMAIN, dns: sst.aws.dns() });
      emailIdentityArn = email.nodes.identity.arn;
    } else {
      const account = aws.getCallerIdentityOutput();
      emailIdentityArn = $interpolate`arn:aws:ses:us-east-1:${account.accountId}:identity/${EMAIL_DOMAIN}`;
    }
    new aws.ssm.Parameter("EmailSender", {
      name: `/adogtame/${$app.stage}/email/sender`,
      type: "String",
      value: EMAIL_SENDER,
    });
    new aws.ssm.Parameter("EmailIdentityArn", {
      name: `/adogtame/${$app.stage}/email/identity-arn`,
      type: "String",
      value: emailIdentityArn,
    });

    const ops = (await import("./infra/ops")).createOps();

    const database = DATABASE_STAGES.includes($app.stage) ? createDatabase() : undefined;

    return {
      ...topics,
      ...ops,
      ...(database ? { databaseClusterArn: database.clusterArn, databaseSecretArn: database.secretArn } : {}),
      url: router.url,
      distributionId: router.distributionID,
      photosBucket: photos.name,
      emailSender: EMAIL_SENDER,
      emailIdentityArn,
    };

    function createDatabase() {
      // The account default VPC avoids the Cloud Map private zone that
      // sst.aws.Vpc creates (USD 0.50/month). The security group has no
      // inbound rules and the instance is not public: only the Data API
      // reaches the database.
      const subnets = aws.ec2.getSubnetsOutput({
        filters: [{ name: "default-for-az", values: ["true"] }],
      });
      const defaultVpc = aws.ec2.getVpcOutput({ default: true });
      const securityGroup = new aws.ec2.SecurityGroup("DatabaseSecurityGroup", {
        description: "Adogtame Aurora cluster, Data API only",
        vpcId: defaultVpc.id,
      });

      const db = new sst.aws.Aurora("Database", {
        engine: "postgres",
        database: "adogtame",
        dataApi: true,
        scaling: { min: "0 ACU", max: "2 ACU", pauseAfter: "5 minutes" },
        vpc: { subnets: subnets.ids, securityGroups: [securityGroup.id] },
      });

      // Services read these to link the cluster (sst.aws.Aurora.get) and to
      // call the Data API with the master secret (one secret, adog_ARCH.md §3.6).
      new aws.ssm.Parameter("DatabaseClusterId", {
        name: `/adogtame/${$app.stage}/db/cluster-id`,
        type: "String",
        value: db.id,
      });
      new aws.ssm.Parameter("DatabaseClusterArn", {
        name: `/adogtame/${$app.stage}/db/cluster-arn`,
        type: "String",
        value: db.clusterArn,
      });
      new aws.ssm.Parameter("DatabaseSecretArn", {
        name: `/adogtame/${$app.stage}/db/secret-arn`,
        type: "String",
        value: db.secretArn,
      });
      return db;
    }
  },
});
