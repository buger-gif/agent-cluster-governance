#!/usr/bin/env node
/**
 * 生成 DSH 插件市场 format-1 索引。
 *
 *   node scripts/make-market-index.mjs                  # npm 源，适合发布后更新索引
 *   node scripts/make-market-index.mjs --source git     # 固定到当前 HEAD 的 git 源
 *   node scripts/make-market-index.mjs --out market/index.json
 *
 * 索引是静态 JSON：DSH 的「发现」页添加它的 URL 就能搜索和安装。
 * 生成后若本机装有 DSH，会用宿主自带的 dsh-plugin-market-index 校验器复核格式。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, "..");
const REPO_DIR = resolve(PKG_DIR, "..");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

const SOURCE = arg("source", "npm");
if (SOURCE !== "npm" && SOURCE !== "git") {
  console.error(`未知 --source：${SOURCE}（只支持 npm 或 git）`);
  process.exit(2);
}
const OUT = resolve(PKG_DIR, arg("out", "market/index.json"));
const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: REPO_DIR, encoding: "utf8" }).trim();

const repoSlug = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(pkg.repository.url);
if (!repoSlug) throw new Error(`repository.url 不是 GitHub 地址：${pkg.repository.url}`);
const [, owner, name] = repoSlug;
const repoUrl = `https://github.com/${owner}/${name}`;
const rawBase = `https://raw.githubusercontent.com/${owner}/${name}/main`;
const indexUrl = `${rawBase}/dsh-plugin/market/index.json`;
const iconSvg = readFileSync(join(PKG_DIR, "icon.svg"), "utf8");
const icon = `data:image/svg+xml;base64,${Buffer.from(iconSvg, "utf8").toString("base64")}`;

const TITLE = {
  en: "Agent cluster governance",
  zh: "集群治理",
};
const DESCRIPTION = {
  en: "Multi-agent governance for DeepSeek Harness. Describe a goal and its boundaries in a workspace; the project owner plans, dispatches work, runs independent verification, and keeps evidence and human approvals in a hash-chained ledger.",
  zh: "给 DeepSeek Harness 用的多 Agent 治理插件。在目标工作区里说清目标和边界，项目负责人负责拆解、交办、独立复核与收口，证据和真人审批写入 hash 链账本。",
};

const commit = SOURCE === "git" ? git("rev-parse", "HEAD") : null;
const publishTimestamp =
  SOURCE === "git" ? Number(git("show", "-s", "--format=%ct", "HEAD")) : Math.floor(Date.now() / 1000);
const source =
  SOURCE === "npm"
    ? { type: "npm" }
    : {
        type: "git",
        url: repoUrl,
        commit,
        ...(pkg.repository.directory ? { path: pkg.repository.directory } : {}),
      };

const index = {
  format: 1,
  title: { en: "Agent Cluster", zh: "集群治理" },
  description: {
    en: "Self-hosted plugin index for Agent Cluster, the multi-agent governance plugin for DeepSeek Harness.",
    zh: "集群治理（Agent Cluster）自托管插件索引：给 DeepSeek Harness 用的多 Agent 治理插件。",
  },
  metadata: {
    categories: {
      "agent-governance": { title: { en: "Agent governance", zh: "Agent 治理" } },
    },
    labels: {
      "multi-agent": { title: { en: "Multi-agent", zh: "多 Agent" } },
      "human-approval": { title: { en: "Human approval", zh: "需真人审批" } },
      "hash-chain": { title: { en: "Hash-chained records", zh: "hash 链记录" } },
    },
    sortKeys: {},
  },
  plugins: [
    {
      name: pkg.name,
      title: TITLE,
      description: DESCRIPTION,
      icon,
      author: pkg.author,
      homepage: pkg.homepage,
      repository: {
        url: repoUrl,
        ...(pkg.repository.directory ? { directory: pkg.repository.directory } : {}),
      },
      metadata: {
        category: "agent-governance",
        keywords: pkg.keywords,
        labels: ["multi-agent", "human-approval", "hash-chain"],
        sortKeys: {},
      },
      versions: [
        {
          version: pkg.version,
          publishTimestamp,
          source,
          ...(pkg.engines?.dsh ? { engines: { dsh: pkg.engines.dsh } } : {}),
        },
      ],
    },
  ],
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(index, null, 2)}\n`, "utf8");
console.log(`wrote ${OUT}`);
console.log(`  ${pkg.name}@${pkg.version}  source=${SOURCE}${SOURCE === "git" ? ` commit=${commit.slice(0, 7)}` : ""}`);

const candidates = [
  process.env.DSH_PLUGIN_MARKET_INDEX,
  join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js"),
].filter(Boolean);
const validator = candidates.find((candidate) => existsSync(candidate));
if (!validator) {
  console.log("  (未找到 DSH 校验器，跳过格式校验)");
} else {
  const { parseMarketIndex } = await import(pathToFileURL(validator).href);
  const parsed = parseMarketIndex(JSON.parse(readFileSync(OUT, "utf8")), indexUrl);
  const version = parsed.plugins[0].versions[0];
  console.log(`  ✓ 通过 format-1 校验：${parsed.plugins[0].name}@${version.version} (${version.source.type})`);
  if (version.source.type === "git") {
    console.log(`    安装 spec = git+${version.source.url}.git#${version.source.commit}${version.source.path ? `&path:/${version.source.path}` : ""}`);
  } else {
    console.log(`    安装 spec = ${parsed.plugins[0].name}@${version.version}`);
  }
}
