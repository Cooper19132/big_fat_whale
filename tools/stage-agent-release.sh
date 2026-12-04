#!/usr/bin/env bash
# 在独立目录准备正式运行文件。运行状态 data/ 留在部署目录。
set -euo pipefail
src="${1:?需要 QQ Agent 源码目录}"
stage="${2:?需要空白暂存目录}"
registry="${NPM_REGISTRY:-https://registry.npmjs.org}"

[[ -d "$stage" && -z "$(ls -A "$stage")" ]] || { echo "暂存目录必须为空" >&2; exit 1; }
for path in package.json package-lock.json src ui; do
  [[ -e "$src/$path" ]] || { echo "源码缺少 $path" >&2; exit 1; }
done
for path in package.json package-lock.json src ui electron scripts test assets prompts asr.py; do
  if [[ -e "$src/$path" ]]; then cp -a -- "$src/$path" "$stage/"; fi
done

cd "$stage"
# npm 新版本会拒绝外部下载地址。仅替换历史锁文件中的已知镜像，
# 包版本和完整性值照原锁文件；安装后还原锁文件供快照对比。
cp package-lock.json .original-lock
node --input-type=module - "$registry" <<'JS'
import fs from 'node:fs';
const registry = new URL(process.argv[2]);
if (registry.protocol !== 'https:' || registry.username || registry.password) {
  throw new Error('NPM_REGISTRY 必须为 HTTPS registry');
}
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
for (const pkg of Object.values(lock.packages)) {
  if (!pkg.resolved) continue;
  const url = new URL(pkg.resolved);
  if (!['https://registry.npmjs.org', 'https://registry.npmmirror.com', registry.origin].includes(url.origin)) {
    throw new Error('锁文件包含未知依赖来源');
  }
  pkg.resolved = registry.href.replace(/\/$/, '') + url.pathname;
}
fs.writeFileSync('package-lock.json', JSON.stringify(lock));
JS
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry="$registry"
mv .original-lock package-lock.json
for f in src/server.js src/orchestrator.js src/tools.js; do node --check "$f"; done
node -e 'for (const name of Object.keys(require("./package.json").dependencies)) require.resolve(name)'
