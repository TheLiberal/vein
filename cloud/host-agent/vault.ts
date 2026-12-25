import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";

// Single-part, checksummed conditional PUTs for Object Lock. No list or delete privilege.
export function vaultWriter(
  bucket: string,
  client = new S3Client({ region: "us-east-2" }),
) {
  return {
    async write(key: string, data: string | ArrayBuffer) {
      const body =
        typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          IfNoneMatch: "*",
          ChecksumSHA256: createHash("sha256").update(body).digest("base64"),
        }),
      );
    },
  };
}
