import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import type { Adapter } from "./broker";
export class STS implements Adapter {
  constructor(
    private bucket: string,
    private role: string,
    private client = new STSClient({ region: "us-east-2" }),
  ) {
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))
      throw Error("invalid bucket");
  }
  async mint(path: string) {
    const arn = "arn:aws:s3:::" + this.bucket;
    const { Credentials: c } = await this.client.send(
      new AssumeRoleCommand({
        RoleArn: this.role,
        RoleSessionName: "vein-" + crypto.randomUUID(),
        DurationSeconds: 900,
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: "s3:ListBucket",
              Resource: arn,
              Condition: { StringLike: { "s3:prefix": path + "*" } },
            },
            {
              Effect: "Allow",
              Action: [
                "s3:GetObject",
                "s3:PutObject",
                "s3:DeleteObject",
                "s3:AbortMultipartUpload",
                "s3:ListMultipartUploadParts",
              ],
              Resource: arn + "/" + path + "*",
            },
          ],
        }),
      }),
      { abortSignal: AbortSignal.timeout(4000) },
    );
    if (
      !c?.AccessKeyId ||
      !c.SecretAccessKey ||
      !c.SessionToken ||
      !c.Expiration ||
      c.Expiration.getTime() > Date.now() + 960000
    )
      throw Error("invalid STS response");
    return {
      AWS_ACCESS_KEY_ID: c.AccessKeyId,
      AWS_SECRET_ACCESS_KEY: c.SecretAccessKey,
      AWS_SESSION_TOKEN: c.SessionToken,
    };
  }
  async revoke(_: string, until: number) {
    return Date.now() >= until;
  }
}
