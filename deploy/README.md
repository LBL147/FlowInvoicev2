# S16 候选版本与隔离演练

从仓库根目录执行 `python -m deploy.package <新文件.zip>`。打包读取已跟踪文件的工作区内容，先复核差异，保留输出的 SHA-256。解压后按下文准备独立配置。沿用 S15 的批次约束、挂载点和 Compose 默认项目名。**演练必须用全新目录、不同的 -p 项目名和回环端口**，不使用默认项目或正式配置。设置 `FLOWINVOICE_ASSISTANT_ONLINE=0` 和 `FLOWINVOICE_LLM_DAILY_CALLS=0`，仅使用随机演练口令和本地样票。在专用终端导出 `PROJECT`、`FLOWINVOICE_PORT`、`FLOWINVOICE_SERVER_BATCH` 和上述两个开关。项目名和端口须未占用，批次名以 `s15-` 开头。

1. 新装用空卷。首次管理员须在交互终端使用 `docker compose -p <项目> -f compose.server.yml exec app python -m scripts.init_admin --db .flowinvoice/batches/<批次>/flowinvoice.db`，隐藏输入口令。原六个账号不含管理员。
2. 升级前停写并停止旧应用，留存镜像 ID、Compose 配置、批次名及独立受限的只读密钥副本。在候选镜像中挂载旧演练数据卷和独立备份目录，运行 `python -m scripts.backup backup <批次目录> <备份目录>`。需能取得 SQLite 写锁。备份保留双库、清单和 objects，副本会话失效，样票另存。
3. 运行 `python -m scripts.backup restore <快照目录> <新卷内同名批次目录>`。确认目标路径正确、校验成功后才启动候选，防止误建新批。重登复查旧单、待办、原件和金额。回退时停候选，另取空卷，从升级前快照恢复同名批次，配回留存的旧镜像和旧配置，再核对。禁止用旧镜像直接打开升级后的库。快照之后的写入不会自动合并。

适用于 Linux 单机上的课程展示。服务器需安装带 Compose v2 的 Docker，能拉取基础镜像、npm 和 Python 依赖。构建包含 PaddleOCR，首次构建可能较久。在线分析还需能访问 `https://api.deepseek.com`。前端由 FastAPI 同源提供，运行时不依赖 Windows、宿主机 Node、宿主机 Python 或开发机环境变量。

## 首次启动

在包含 `compose.server.yml` 的项目根目录运行。S15 使用独立的 Compose 项目和数据卷，已有 S14 离线批次不会导入。

1. 在全新的独立目录中用支持 UTF-8 文件名的工具解压。部分 Linux 版 `unzip` 会把政策文件名错误转码，导致审核总结和通知里的引用乱码。以下示例用 Python 3 解压，按实际位置替换压缩包路径。构建时会检查五份中文政策文件。

   ```sh
   python3 -m zipfile -e /path/to/FlowInvoice-S16-linux.zip .
   ls app/policy/clauses
   install -d -m 700 .flowinvoice/server-secrets
   ```

2. 通过 SSH/SFTP 单独传输项目内的 `.flowinvoice/server-secrets/server.json` 到服务器同一相对位置。文件含 DeepSeek 密钥和六个初始口令，不在部署包、镜像或 Git 中。保留私有备份，不要放进公开下载目录、聊天或截图。若尚未生成配置，可选用服务器的 `python3 deploy/configure.py` 首次创建。脚本优先使用进程中的 `DEEPSEEK_API_KEY`，否则隐藏输入，留空可纯离线启动。重新生成会得到不同的初始密码。

3. 使用部署账号执行以下命令。私有目录仅允许所有者进入，目录中的单个文件以只读模式挂给容器内的非特权账号。

   ```sh
   chmod 700 .flowinvoice/server-secrets
   chmod 444 .flowinvoice/server-secrets/server.json
   docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml config --quiet
   docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml up -d --build
   docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml ps
   curl -fsS "http://127.0.0.1:${FLOWINVOICE_PORT:?请设置独立端口}/healthz"
   ```

   等待服务变为 healthy。健康检查仅验证应用可访问，不会发起付费模型请求。若启动失败，可查看 `docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml logs --tail=60 app`，勿公开含业务信息的日志。

4. 默认端口只绑定服务器回环地址。展示电脑可执行 `ssh -N -L 18000:127.0.0.1:8000 用户名@服务器地址`，保持连接并访问 [本机转发入口](http://127.0.0.1:18000/)。多人演示可在服务器配置带访问控制的 HTTPS 反向代理，将整个站点转发至 `127.0.0.1:8000`。仅使用虚构票据与模拟付款。

## 演示顺序

工号对应的初始口令在私有配置的 `passwords` 中。请私下分发各自账号的口令。

| 工号 | 角色 | 财务助手演示 |
| --- | --- | --- |
| 3001 | 出纳 | 公司汇总 → 生成财务月报 → 导出报告。新批次当月模拟付款 2,260 元，上月 260 元。 |
| 1002 | 员工 | 指定单据 → 选 2,000 元跨月报销单 → 分析异常原因和补正建议 → 查看原单。住宿 450 元，限额 300 元，超额 150 元。 |
| 1001 | 员工 | 我的报销 → 我还有多少钱没到账？在审、待付按当前状态计算。 |
| 2001、2003 | 复核人 | 我的待办 → 哪些异常需要核对？只包含当前分配给本人的任务。 |
| 4001 | 终审人 | 查看公司汇总或本人待办，汇总权限不会解锁全部原单。 |

复现四票报销时，在服务器上把新批次样票复制到一个新的目录，然后传给演示电脑。

```sh
docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml cp "app:/srv/flow/.flowinvoice/batches/${FLOWINVOICE_SERVER_BATCH:?请指定批次}/tickets" "./$PROJECT-tickets"
```

1001 使用本批 1,800 元申请提交 A 至 D 四张样票。D 票发生历史重复，入审 2,000 元。查看指定单据，可核对拒收、住宿和预算超标。首次演示建议当天建批，跨月后需选择建批月份查看原付款基线。

## AI 范围和故障切换

- 服务端默认使用 `deepseek-v4-flash`。登录后在财务助手或单据助手页面能看到开关。打开页面不扣费，开启在线分析后，支持的问题可能产生 API 费用。财务助手历史按账号保存，回看时复核权限。每日调用上限默认 100，按北京时间重置。
- 金额、权限、规则与条款由服务端核对。财务助手发送受控的事实短句与候选建议，模型选择重点顺序和复核建议。单据助手可用模型组织已有事实。原始问句、姓名、原件和单号不发送给模型。模型不能审批、付款或改账。请以每条回复的「DeepSeek」或「规则回答」标志判断实际模式。
- 审核与助手独立。审核默认 `FLOWINVOICE_REVIEW_MODE=rules`，仅当配置了密钥且 `FLOWINVOICE_REVIEW_BATCH` 精确匹配获准的服务器批次时，才装配 `shadow`（影子）或 `assist`（辅助）客户端。S17 任务 02 尚未接入提交后的调查，报销图继续按规则处理。影子请求也计入全局日限额，另受 `FLOWINVOICE_LLM_SHADOW_DAILY_CALLS` 限制（默认 20），不能使用全局最后一次额度。
- 未配置密钥、网络故障、超时或模型输出无效时仍可查阅本地结果。若需整场关闭模型，在项目根目录的私有 `.env` 中设置 `FLOWINVOICE_ASSISTANT_ONLINE=0`、`FLOWINVOICE_REVIEW_MODE=rules` 和 `FLOWINVOICE_LLM_DAILY_CALLS=0` 并执行 `docker compose -p "${PROJECT:?请设置独立项目名}" -f compose.server.yml up -d --force-recreate`。更换密钥后同样重建容器，保留原账号口令和数据卷。
- 单进程 SQLite 演示数据存于 `state` 卷，OCR 缓存在 `models` 卷。重启复用原批次，仅缺失的账号使用初始密码。更改 JSON 不能重置已有账号。切勿删除数据卷。要准备全新彩排，可在 `.env` 设置新的 `FLOWINVOICE_SERVER_BATCH=s15-rehearsal2`，重新执行启动命令，并相应调整样票路径。切回原批次名可查看之前的数据。
