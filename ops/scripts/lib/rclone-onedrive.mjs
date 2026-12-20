/**
 * CI 에서 rclone 으로 개인 OneDrive 를 여는 헬퍼. 토큰은 Neon(onedrive-token.mjs)에서 읽고,
 * rclone 이 갱신한 최신 토큰을 닫을 때 되쓴다. 원격 이름은 `od:` 이고 루트는 OneDrive 최상위다.
 *
 * 필요 환경변수: DATABASE_URL, ONEDRIVE_TOKEN_KEY, ONEDRIVE_DRIVE_ID
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureTables, getSql, keyFrom, loadToken, saveToken } from "./onedrive-token.mjs";

const execFileAsync = promisify(execFile);

export async function openOneDrive() {
  const driveId = process.env.ONEDRIVE_DRIVE_ID?.trim();
  if (!driveId) throw new Error("ONEDRIVE_DRIVE_ID 가 없다.");
  const key = keyFrom(process.env.ONEDRIVE_TOKEN_KEY);
  const sql = getSql();
  await ensureTables(sql);
  const tokenBefore = await loadToken(sql, key);

  const dir = await mkdtemp(path.join(os.tmpdir(), "od-"));
  const conf = path.join(dir, "rclone.conf");
  await writeFile(conf, `[od]\ntype = onedrive\ndrive_type = personal\ndrive_id = ${driveId}\ntoken = ${tokenBefore}\n`, {
    mode: 0o600,
  });

  async function rclone(args, opts = {}) {
    const { stdout } = await execFileAsync("rclone", ["--config", conf, ...args], {
      maxBuffer: 256 * 1024 * 1024,
      ...opts,
    });
    return stdout;
  }

  // OneDrive 는 이름의 유니코드 정규화를 구분한다. 맥에서 만든 폴더는 NFD(자모 분리)로 올라가기도 해서
  // (2026-11-21 개념 폴더 재정리 때 사건/, 인물/, 조직/, 프로젝트/ 등이 NFD 로 다시 생겼다) 코드가 쓰는 NFC 경로로는
  // "directory not found" 가 난다. resolve() 가 경로를 한 칸씩 부모 목록과 NFC 로 맞춰 서버의 실제 이름으로 바꾼다.
  // 없는 칸부터는 받은 그대로 둔다(새로 만들 경로).
  const listCache = new Map();
  async function childNames(parent) {
    if (!listCache.has(parent)) {
      const p = rclone(["lsjson", "--max-depth", "1", "--no-modtime", "--no-mimetype", `od:${parent}`])
        .then((raw) => JSON.parse(raw).map((i) => i.Name))
        .catch(() => null);
      listCache.set(parent, p);
    }
    return listCache.get(parent);
  }
  async function resolve(odPath) {
    const segs = odPath.split("/").filter(Boolean);
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      const names = await childNames(out.join("/"));
      const want = segs[i].normalize("NFC");
      const hit = names?.find((n) => n === segs[i]) ?? names?.find((n) => n.normalize("NFC") === want);
      if (!hit) return [...out, ...segs.slice(i)].join("/");
      out.push(hit);
    }
    return out.join("/");
  }
  /** rclone 인자로 쓸 `od:<서버 실제 경로>`. */
  async function remote(odPath) {
    return `od:${await resolve(odPath)}`;
  }

  async function close() {
    try {
      const text = await readFile(conf, "utf8").catch(() => "");
      const line = text.split("\n").find((l) => l.startsWith("token = "));
      const latest = line ? line.slice("token = ".length).trim() : null;
      if (latest && latest !== tokenBefore) {
        await saveToken(sql, key, latest);
        console.log("OneDrive 토큰 갱신분을 Neon 에 저장");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return { conf, sql, rclone, resolve, remote, close };
}
