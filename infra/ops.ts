/// <reference path="../.sst/platform/config.d.ts" />

/**
 * CI/CD, budget and observability (ADO-9, ADO-19).
 *
 * - GitHub OIDC provider (one per account, owned by `dev`) and the deploy role
 *   `adogtame-github-deploy-<stage>`, trusted only by `adogtame-*` repos of the
 *   organization on the `dev` and `main` branches.
 * - Account level pieces (only the `dev` stage creates them): SNS topic
 *   `adogtame-budget-alerts`, monthly USD 15 budget and three CloudWatch alarms.
 *   They do not cost anything: 2 free budgets and 10 free alarms.
 */

const GITHUB_ORG = "Magdala-Commitee-Corporation";
// GitHub puts immutable ids in the `sub` claim of new repositories
// (`repo:<org>@<orgId>/<repo>@<repoId>:ref:...`); the plain form is kept too.
const GITHUB_ORG_ID = "338620245";
const OWNER_STAGE = "dev";
const BUDGET_USD = "15";
const ALERT_EMAIL_PARAMETER = "/adogtame/ops/alert-email";

export function createOps() {
  const stage = $app.stage;
  const account = aws.getCallerIdentityOutput();
  const owner = stage === OWNER_STAGE;

  // GitHub OIDC provider. Only one can exist per account.
  const providerArn = owner
    ? new aws.iam.OpenIdConnectProvider("GithubOidc", {
        url: "https://token.actions.githubusercontent.com",
        clientIdLists: ["sts.amazonaws.com"],
      }).arn
    : $interpolate`arn:aws:iam::${account.accountId}:oidc-provider/token.actions.githubusercontent.com`;

  // The trust policy is the real protection: only these repos and branches.
  const role = new aws.iam.Role("GithubDeployRole", {
    name: `adogtame-github-deploy-${stage}`,
    maxSessionDuration: 7200,
    assumeRolePolicy: $jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Federated: providerArn },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
            StringLike: {
              "token.actions.githubusercontent.com:sub": ["dev", "main"].flatMap((branch) => [
                `repo:${GITHUB_ORG}/adogtame-*:ref:refs/heads/${branch}`,
                `repo:${GITHUB_ORG}@${GITHUB_ORG_ID}/adogtame-*:ref:refs/heads/${branch}`,
              ]),
            },
          },
        },
      ],
    }),
  });
  // `sst deploy` creates IAM roles, Lambdas, API Gateway, CloudFront, etc.
  // For a student project AdministratorAccess behind the trust policy above is
  // accepted (documented in the README).
  new aws.iam.RolePolicyAttachment("GithubDeployRoleAdmin", {
    role: role.name,
    policyArn: "arn:aws:iam::aws:policy/AdministratorAccess",
  });
  new aws.ssm.Parameter("GithubDeployRoleArn", {
    name: `/adogtame/${stage}/ops/github-deploy-role-arn`,
    type: "String",
    value: role.arn,
  });

  if (!owner) return { githubDeployRoleArn: role.arn };

  // Budget alerts topic. Budgets and CloudWatch need permission to publish.
  const topic = new aws.sns.Topic("BudgetAlerts", { name: "adogtame-budget-alerts" });
  new aws.sns.TopicPolicy("BudgetAlertsPolicy", {
    arn: topic.arn,
    policy: $jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service: ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"] },
          Action: "sns:Publish",
          Resource: topic.arn,
          Condition: { StringEquals: { "aws:SourceAccount": account.accountId } },
        },
      ],
    }),
  });
  new aws.ssm.Parameter("BudgetAlertsTopicArn", {
    name: "/adogtame/ops/alerts-topic-arn",
    type: "String",
    value: topic.arn,
  });

  // Optional: subscribe the email stored in SSM (never hardcoded in the repo).
  // `aws ssm put-parameter --name /adogtame/ops/alert-email --type String --value <email>`
  const alertEmail = aws.ssm
    .getParametersByPathOutput({ path: "/adogtame/ops", withDecryption: false })
    .apply((r) => r.names.map((n, i) => ({ n, v: r.values[i] })).find((p) => p.n === ALERT_EMAIL_PARAMETER)?.v);
  alertEmail.apply((email) => {
    if (email) {
      new aws.sns.TopicSubscription("BudgetAlertsEmail", { topic: topic.arn, protocol: "email", endpoint: email });
    }
  });

  new aws.budgets.Budget("MonthlyBudget", {
    name: "adogtame-monthly",
    budgetType: "COST",
    limitAmount: BUDGET_USD,
    limitUnit: "USD",
    timeUnit: "MONTHLY",
    notifications: [50, 80, 100].map((threshold) => ({
      comparisonOperator: "GREATER_THAN",
      threshold,
      thresholdType: "PERCENTAGE",
      notificationType: "ACTUAL",
      subscriberSnsTopicArns: [topic.arn],
    })),
  });

  // Alarm 1 and 2: Lambda errors and throttles, summed across the account
  // (metric without dimensions). Quiet in normal use.
  const lambdaAlarm = (id: string, metricName: string, threshold: number, description: string) =>
    new aws.cloudwatch.MetricAlarm(id, {
      name: `adogtame-lambda-${metricName.toLowerCase()}`,
      alarmDescription: description,
      namespace: "AWS/Lambda",
      metricName,
      statistic: "Sum",
      period: 300,
      evaluationPeriods: 1,
      threshold,
      comparisonOperator: "GreaterThanOrEqualToThreshold",
      treatMissingData: "notBreaching",
      alarmActions: [topic.arn],
    });
  lambdaAlarm("LambdaErrors", "Errors", 10, "10 or more Lambda errors in 5 minutes");
  lambdaAlarm("LambdaThrottles", "Throttles", 5, "5 or more Lambda throttles in 5 minutes");

  // Alarm 3: messages waiting in any dev dead-letter queue. The queues are
  // found at deploy time, so redeploy infra after adding or renaming a DLQ.
  const dlqNames = aws.sqs
    .getQueuesOutput({ queueNamePrefix: "adogtame-" })
    .apply((r) =>
      r.queueUrls.map((u) => u.split("/").pop()!).filter((n) => /-dev-/.test(n) && /dlq/i.test(n)).slice(0, 10),
    );
  dlqNames.apply((names) => {
    if (names.length === 0) return;
    new aws.cloudwatch.MetricAlarm("DeadLetterMessages", {
      name: "adogtame-dev-dlq-messages",
      alarmDescription: "There are messages in a dev dead-letter queue",
      comparisonOperator: "GreaterThanThreshold",
      threshold: 0,
      evaluationPeriods: 1,
      treatMissingData: "notBreaching",
      alarmActions: [topic.arn],
      metricQueries: [
        ...names.map((name, i) => ({
          id: `q${i}`,
          metric: {
            namespace: "AWS/SQS",
            metricName: "ApproximateNumberOfMessagesVisible",
            dimensions: { QueueName: name },
            period: 300,
            stat: "Maximum",
          },
        })),
        {
          id: "total",
          expression: names.map((_, i) => `q${i}`).join(" + "),
          label: "Messages in DLQs",
          returnData: true,
        },
      ],
    });
  });

  return { githubDeployRoleArn: role.arn, alertsTopicArn: topic.arn };
}
