import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

interface ObjectMetadata {
  mimeType: string;
  etag: string;
}

function pathSegment(value: string): string {
  if (!value || value.startsWith(".") || basename(value) !== value || /[\\\\\x00]/.test(value)) {
    throw new Error("올바르지 않은 오브젝트 저장 경로입니다.");
  }
  return value;
}

export class LocalObjectStorage {
  constructor(private readonly root: string) {}

  private bucketPath(bucket: string): string {
    return join(this.root, pathSegment(bucket));
  }

  private objectPath(bucket: string, key: string): string {
    return join(this.bucketPath(bucket), pathSegment(key));
  }

  async initialize(buckets: string[]): Promise<void> {
    await Promise.all(buckets.map(bucket => mkdir(this.bucketPath(bucket), { recursive: true, mode: 0o700 })));
  }

  async put(bucket: string, key: string, data: Buffer, mimeType: string): Promise<{ etag: string; size: number }> {
    const destination = this.objectPath(bucket, key);
    const temp = await mkdtemp(join(this.bucketPath(bucket), ".upload-"));
    const etag = createHash("sha256").update(data).digest("hex");
    try {
      await writeFile(join(temp, "data"), data, { mode: 0o600 });
      await writeFile(join(temp, "metadata.json"), JSON.stringify({ mimeType, etag }), { mode: 0o600 });
      await rename(temp, destination);
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
    return { etag, size: data.length };
  }

  read(bucket: string, key: string): Promise<Buffer> {
    return readFile(join(this.objectPath(bucket, key), "data"));
  }

  remove(bucket: string, key: string): Promise<void> {
    return rm(this.objectPath(bucket, key), { recursive: true, force: true });
  }

  async stat(bucket: string, key: string): Promise<{ size: number; mimeType: string; etag: string; lastModified: Date }> {
    const object = this.objectPath(bucket, key);
    const [data, json] = await Promise.all([
      stat(join(object, "data")),
      readFile(join(object, "metadata.json"), "utf8"),
    ]);
    const metadata = JSON.parse(json) as ObjectMetadata;
    return {
      size: data.size,
      mimeType: metadata.mimeType,
      etag: metadata.etag,
      lastModified: data.mtime,
    };
  }

  async list(
    bucket: string,
    prefix = "",
    limit = Number.POSITIVE_INFINITY,
  ): Promise<Array<{ key: string; size: number; lastModified: Date; etag: string }>> {
    const entries = await readdir(this.bucketPath(bucket), { withFileTypes: true });
    const results: Array<{ key: string; size: number; lastModified: Date; etag: string }> = [];
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (!entry.isDirectory() || entry.name.startsWith(".") || !entry.name.startsWith(prefix)) continue;
      try {
        const { size, lastModified, etag } = await this.stat(bucket, entry.name);
        results.push({ key: entry.name, size, lastModified, etag });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return results;
  }
}
