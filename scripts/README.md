# 本机免重启热部署与回滚脚本

本目录提供 `deploy-local.mjs`（热部署）与 `rollback-local.mjs`（一键回滚），零外部依赖，使用 Node.js 原生 ESM（Node 18+，自带 `fetch`）。

## 原理简述

- 部署会把仓库的 `lib/*.js` 与 `package.json` 覆盖到 `~/.dsh/profiles/web/node_modules/@orderg-x/dsh-pages`，保留目标目录原有的 `cordis.patch.yml` 与未变更的 `locale/`。
- 覆盖后脚本会修改 `~/.dsh/profiles/web/cordis.patch.yml` 末尾的标记注释行（`# dsh-pages m88 hot-reload: ...`），触发 `dsh-hmr` 重新比对模块并热重挂插件（重新注册路由与 `show_page` 工具），无需重启 DSH。
- 每次部署前都会把当前线上 `lib/` 与 `package.json` 备份到 `~/.dsh/dsh-pages/backups/pre-m88-<时间戳>/`，并维护 `latest.json`（旧的 `latest.json` 转存为 `previous-latest.json`）。
- 脚本绝不会触碰 `~/.dsh/dsh-pages/pages` 里的用户页面数据。

## 怎么部署

先在仓库根目录预览计划（不写任何文件）：

```bash
node scripts/deploy-local.mjs --dry-run
```

确认无误后执行热部署：

```bash
node scripts/deploy-local.mjs
```

常用参数：

- `--dry-run`：只打印计划动作，不写文件、不发健康检查请求。
- `--skip-reload`：只复制文件并备份，不改 `cordis.patch.yml`（适合只改了前端 `client.js`、只想热推前端的场景）。
- `--port <端口>`：健康检查端口，默认 `3080`。
- `--repo`、`--target-dir`、`--profile-dir`：自定义源码、目标插件与 profile 目录（当 `--profile-dir` 非默认路径时，备份存放在 `<profile-dir>/.dsh-pages-backups/`）。

## 怎么回滚

查看全部备份（含各自版本与时间）：

```bash
node scripts/rollback-local.mjs --list
```

回滚到最近一次部署前的备份（读取 `latest.json`）：

```bash
node scripts/rollback-local.mjs
```

指定某个历史备份目录回滚（可先加 `--dry-run` 预览）：

```bash
node scripts/rollback-local.mjs --backup "C:/Users/youzy2/.dsh/dsh-pages/backups/pre-m88-20261229-160000"
```

回滚同样支持 `--dry-run`、`--skip-reload`、`--target-dir`、`--profile-dir`、`--port`。

## 怎么验证

- **自动健康检查**：部署或回滚（未加 `--skip-reload`）会自动每 500ms 请求一次 `http://127.0.0.1:3080/dsh-pages/api/list`，最多等 15 秒；返回 `401`（未登录，路由已注册）、`200` 或 `403` 即判定通过，返回 `404` 或超时说明未恢复。
- **手动验证路由**：执行 `curl -i http://127.0.0.1:3080/dsh-pages/api/list`，未登录时返回 `401` 即说明插件接口已挂载。
- **验证前端**：脚本会打印 `client.js` 的 `mtime` 变化；前端 `dsh-client-hmr` 每 500ms 轮询自动推送给浏览器，若页面未自动热更新，按 `F5` 刷新浏览器即可。
- **部署失败处理**：若 15 秒内健康检查未恢复，脚本会以非零退出码退出并给出警告，请立刻运行 `node scripts/rollback-local.mjs`。
