/**
 * Sets a 14-day retention on every Lambda log group of the Adogtame dev apps
 * (ADO-19, RNF-12). Log groups created by SST default to 30 days or never
 * expire. Safe to repeat; run it again after deploying new functions.
 *
 *   npm run logs:retention            # stage dev (default)
 *   npm run logs:retention -- --dry   # only list
 */
import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
  PutRetentionPolicyCommand,
} from "@aws-sdk/client-cloudwatch-logs";

const RETENTION_DAYS = 14;
const stage = process.argv.find((a) => a.startsWith("--stage="))?.split("=")[1] ?? "dev";
const dry = process.argv.includes("--dry");

// SST truncates the app name (adogtame-aut-dev-..., adogtame-dog-dev-...).
const belongsToStage = (name: string) => new RegExp(`^/aws/lambda/adogtame-[a-z]+-${stage}-`).test(name);

const logs = new CloudWatchLogsClient({ region: "us-east-1" });
let token: string | undefined;
let updated = 0;
do {
  const page = await logs.send(
    new DescribeLogGroupsCommand({ logGroupNamePrefix: "/aws/lambda/adogtame-", nextToken: token }),
  );
  for (const group of page.logGroups ?? []) {
    const name = group.logGroupName!;
    if (!belongsToStage(name) || group.retentionInDays === RETENTION_DAYS) continue;
    console.log(`${dry ? "[dry] " : ""}${name}: ${group.retentionInDays ?? "never"} -> ${RETENTION_DAYS} days`);
    if (!dry) await logs.send(new PutRetentionPolicyCommand({ logGroupName: name, retentionInDays: RETENTION_DAYS }));
    updated++;
  }
  token = page.nextToken;
} while (token);
console.log(`${updated} log group(s) ${dry ? "to update" : "updated"}.`);
