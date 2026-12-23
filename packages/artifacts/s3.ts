import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ArtifactObjects } from "./index.js";

const hex = (value: string) => Buffer.from(value, "base64").toString("hex");

export class S3ArtifactObjects implements ArtifactObjects {
	constructor(
		private readonly client: S3Client,
		private readonly bucket: string,
	) {}

	async putIfAbsent(key: string, bytes: Uint8Array, sha256: string) {
		if (!this.bucket) throw new Error("storage unavailable");
		try {
			await this.client.send(
				new PutObjectCommand({
					Bucket: this.bucket,
					Key: key,
					Body: bytes,
					ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
					IfNoneMatch: "*",
				}),
			);
			return true;
		} catch (error) {
			const status = (error as { $metadata?: { httpStatusCode?: number } })
				.$metadata?.httpStatusCode;
			const name = (error as { name?: string }).name;
			if (status === 409 || status === 412 || name === "PreconditionFailed")
				return false;
			throw error;
		}
	}

	async checksum(key: string) {
		if (!this.bucket) throw new Error("storage unavailable");
		try {
			const result = await this.client.send(
				new HeadObjectCommand({
					Bucket: this.bucket,
					Key: key,
					ChecksumMode: "ENABLED",
				}),
			);
			return result.ChecksumSHA256 ? hex(result.ChecksumSHA256) : null;
		} catch (error) {
			if (
				(error as { $metadata?: { httpStatusCode?: number } }).$metadata
					?.httpStatusCode === 404
			)
				return null;
			throw error;
		}
	}

	async delete(key: string) {
		if (!this.bucket) throw new Error("storage unavailable");
		await this.client.send(
			new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
		);
	}

	signedGet(key: string, expiresIn: number) {
		if (!this.bucket) throw new Error("storage unavailable");
		return getSignedUrl(
			this.client,
			new GetObjectCommand({ Bucket: this.bucket, Key: key }),
			{ expiresIn },
		);
	}
}

export function s3Artifacts(env: NodeJS.ProcessEnv) {
	return new S3ArtifactObjects(
		new S3Client({
			region: env.AWS_REGION ?? "us-east-1",
			endpoint: env.S3_ENDPOINT,
			forcePathStyle: Boolean(env.S3_ENDPOINT),
		}),
		env.ARTIFACTS_BUCKET ?? "",
	);
}
