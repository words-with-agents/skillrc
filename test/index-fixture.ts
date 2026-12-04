// A well-known skills index served from a map of routes, for tests that stub fetch.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export type Files = Record<string, string | Uint8Array>;
export type Routes = Map<string, { body: Uint8Array | string; type: string }>;

function tarHeader(name: string, size: number, type = "0", linkpath = ""): Buffer {
  const header = Buffer.alloc(512);
  const put = (value: string, offset: number, length: number) =>
    header.write(value.slice(0, length), offset, length, "utf8");
  put(name, 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(linkpath, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return header;
}

function tgz(files: Files): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    parts.push(tarHeader(name, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** A v0.2.0 index of archive skills at `/.well-known/agent-skills/`. */
export function serveIndexV2(routes: Routes, list: { name: string; files: Files }[]) {
  const entries = list.map((skill) => {
    const archive = tgz(skill.files);
    routes.set(`/.well-known/agent-skills/${skill.name}.tar.gz`, {
      body: archive,
      type: "application/gzip",
    });
    return {
      name: skill.name,
      type: "archive",
      description: `The ${skill.name} skill`,
      url: `${skill.name}.tar.gz`,
      digest: `sha256:${sha256(archive)}`,
    };
  });
  routes.set("/.well-known/agent-skills/index.json", {
    body: JSON.stringify({
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: entries,
    }),
    type: "application/json",
  });
}
