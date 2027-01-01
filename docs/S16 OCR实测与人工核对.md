# S16 任务 08　Linux OCR 实测与人工核对

2027-01-01 本地验收通过。全部为自行合成样本，未使用真实票据或外部识别服务。税务验真、付款和邮件均为模拟。以下链接中的测试产物仅保存在验收机。

## 环境和运行方式

- 本机无 Docker、无既有 WSL 发行版。校验 Ubuntu Base 官方包后在独立目录导入 WSL2 实例 `fi08-8a245c04`。Ubuntu 24.04.5 LTS x86_64，内核 6.18.40.1-microsoft-standard-WSL2。使用 unshare 创建独立 PID、挂载、IPC 和 UTS 命名空间容器，测试批次与权重均在专用实例磁盘。性能和逐票接口测试另隔离网络，仅有关闭的 lo。浏览器服务只监听 127.0.0.1:18609，用离线脚本禁止外连。未构建 Docker 镜像、未验证生产部署。
- AMD Ryzen 7 7735H，WSL 可见 16 逻辑 CPU、7,560 MiB 内存、2,048 MiB swap，cgroup CPU 和内存均无额外上限。Python 3.12.3，PaddleOCR 3.4.1、PaddlePaddle 3.3.1、PaddleX 3.4.3、PyMuPDF 2.3、Pillow 13.0.0。按 Dockerfile 服务端范围安装，排除向量训练和 pytest。Linux wheel 使用 PyPI 官方 SHA-256 校验后离线安装。Windows 和 Linux 的 pip check 均通过。
- PaddleX 官方 BOS 的 [PP-OCRv5_server_det](https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv5_server_det_infer.tar)（88,340,480 字节）和 [PP-OCRv5_server_rec](https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv5_server_rec_infer.tar)（84,869,120 字节）。CPU 4 线程，关闭 MKLDNN、方向和去畸变，检测长边上限 736。惰性初始化，单进程串行复用预测器，避免批内同时加载和推理串票。
- UID/GID 10001 自行解包和读写缓存。服务沿用 compose 的 `/home/flow/.paddlex/official_models/<模型名>`，性能复测用新的 `PADDLE_PDX_CACHE_HOME`。每个模型目录包含 inference.json、inference.yml、inference.pdiparams。离线脚本置 `FLOWINVOICE_OCR_OFFLINE=1`，文件缺失直接提示，避免模型站点重试。未启用离线开关的首次联网自动拉取未测，本轮从官方包预置到空目录。

## 解析与人工核对

按内容分派 XML → PDF → OFD → UTF-8 文本 → 图片。PDF 优先内嵌发票 XML，其次文本层，无文本时按 150 dpi 渲染并识别。残缺文本层提示补正。OFD 优先内嵌 XML，其次读取 TextObject。文本依赖标签与冒号。图片支持 PNG、JPEG、BMP、WebP。单页或图片超过 1,600 万像素、扫描 PDF 超过 10 页、OFD 展开超过 64 MiB 时要求拆分。单次最多 10 张。

1. 图片和 PDF 在提交页按文件预识别。新接口 `POST /api/reimburse/recognize` 只接收本次上传，不写发票池，不读历史路径，不缓存响应。需要报销提交权限和有效会话、CSRF。按文件对象隔离迟到响应，同名重传清空确认。
2. 每张走 OCR 的图片或扫描件都须对照原件核对票号、日期、金额、票种。错误时在列表移除该票并换清晰原件或数电票 XML。没有人工改值入口。勾选记录员工确认，不能证明员工确实看过原件。
3. 后端重读原件，以解析方式决定是否核对。按上传序号比较四字段，客户端的金额、已确认标记和识别方式不能替换原值。缺确认、不一致、低置信（任一行低于 0.90）、OCR 票号非 8～32 位数字、日期或金额异常均在验真入池前拒收。全拒退回，混合批仅有效票入审。拒收票无预算占用和付款。退回补正生成新单，重新识别、模拟验真、活动票号查重、汇总、政策和预算检查，原单不改。
4. 修复空标签跨行吞值、多个票号只取首个、非法千分位被去逗号、大小写冲突、税额与含税合计混用、无效日历日期、打车行程单误分机票、损坏附件回落及模型异常拖累同批。应用识别链不再向外部模型请求补齐。旧单沿用原快照、原件授权和现有审批付款规则。未改变数据库结构、存储口径或索引，无新增迁移。

## 样本与结果

[生成器](../qa/ocr_samples.py)先定义真值再绘制，未从识别结果反推。以下 20 份均为合成样本，日期统一为 2026-12-31，16 为无效日期，非票据无日期。除缺失、冲突和无效字段外，表中为预期值。秒数为单文件解析，含文件读取，不含模型初始化。小于 0.001 秒以 <.001 表示。

|编号与文件|票号|元|票种|预期及最终实测|首次 / 重启后（秒）|
|---|---|---:|---|---|---|
|01 clear.png|88012201|528.50|火车|核对后入审|8.355 / 7.936|
|02 tilted.jpg|88012202|450.00|住宿|倾斜 5°，核对后入审|9.440 / 7.736|
|03 tiny.png|88012203|528.50|火车|142×88，低置信，要求重传|1.912 / 1.651|
|04 scan.pdf|88012204|1,021.50|机票|扫描件，核对后入审|9.689 / 8.760|
|05 layer.pdf|88012205|450.00|住宿|文本层入审|.007 / .008|
|06 hotel.xml|88012206|450.00|住宿|入审|.001 / <.001|
|07 train.ofd|88012207|528.50|火车|嵌入 XML 入审|.002 / .001|
|08 history.txt|88012208|260.00|住宿|先模拟付款，再传拒重|.001 / <.001|
|09 same.xml|88012206|450.00|住宿|与 06 重复，拒收|.001 / <.001|
|10 missing.png|缺失|528.50|火车|票号缺失|8.423 / 7.033|
|11 blank.png|—|—|—|非票据图片拒收|6.252 / 6.862|
|12 broken.pdf|—|—|—|损坏拒收|.001 / .001|
|13 other.bin|—|—|—|上传 400，表中计解析器单测耗时|.047 / .031|
|14 upper.txt|88012214|1,021.50|机票|千分位、税额、大小写一致入审|.001 / .001|
|15 conflict.txt|88012215|冲突|火车|528.50 与伍佰元整冲突|<.001 / <.001|
|16 bad-date.txt|88012216|528.50|火车|2 月 30 日拒收|<.001 / <.001|
|17 partial.pdf|88012217|缺失|机票|残缺文本层只有税额，拒收|.002 / .002|
|18 ambiguous.png|88012218|528.50|火车|O 与 0 混淆，双票号拒收|7.567 / 7.401|
|19 tax.xml|88012219|106.00|住宿|未税 100、税 6，含税 106 入审|.001 / <.001|
|20 lost-dot.txt|88012220|1,021.50|机票|102150 与大写冲突，拒收|<.001 / <.001|

- 图片 6、扫描 PDF 1、文本 PDF 2、损坏 PDF 1、XML 3、OFD 1、TXT 5、其他 1。两轮逐字段输出一致。正常、非重复且有完整真值的 9 份（01～07、14、19）中，票号、日期、金额、票种各 **8/9（88.89%）**，四项全对 8/9。03 算失败，未去掉。只看其中需要视觉识别的 01～04，各字段 **3/4（75%）**。不能推断真实发票准确率。
- 全集原始抽取覆盖另计。对每个给出真值的字段计分，缺输出计失败，含故意构造的异常及重复票。票号 10/16、日期 10/16、金额 10/15、票种 10/17。四字段匹配 10 份，其中 2 份为重复票，未计入成功入审。另 10 份无完整输出，含 9 份预设异常及 1 份低分辨率失败。
- [实际提交](../qa/ocr_matrix.py)互斥结果为无需 OCR 确认入审 5、核对后入审 3、安全拒收 12（识别或格式 10、重复 2）、错误放行 0。人工确认 3 份，异常重传另计。逐票接口按顺序上传验证活动池，浏览器把 06 和 09 放入同一次请求，两者仅入池一张。
- [首轮修复前](../.flowinvoice/fi08-8a245c04/cold.json)的 18 将两行读成同号，未按预期识别冲突。现多个票号标签即阻断，不按字符相似度改号。初轮清晰图首识别 29.807 秒、峰值 4,559,400 KiB，限制检测尺寸后复测。未遇到行序导致的错误放行，复杂表格、乱序多栏、未标记的小数点丢失和高置信错读仍需对照原件。
- 最终空目录解包 0.380 秒，[首次加载](../.flowinvoice/fi08-8a245c04/first.json) 4.873 秒、首识别 8.355 秒、末尾重复 8.936 秒，峰值 2,558,880 KiB。[新容器断网复用](../.flowinvoice/fi08-8a245c04/restart.json)加载 2.808 秒、首识别 7.936 秒、重复 7.420 秒，峰值 2,594,684 KiB（约 2.47 GiB）。峰值为 Linux 进程 ru_maxrss。单轮计时，未清系统页缓存，期间有其他回归负载，未进行并发压测。
- [逐票业务记录](../.flowinvoice/fi08-8a245c04/verified.json)与[故障记录](../.flowinvoice/fi08-8a245c04/faults.json)。独立空缓存、损坏模型配置触发 ParserError、4100×4000 图片超限均安全拒绝，各场景下文本 PDF、XML、OFD 正常。MemoryError 为单测注入，未触发系统级 OOM。

## 浏览器与财务验收

- [Linux Chromium 验收记录](../output/playwright/s16-08/s16-ocr-3acaa3398af1/checks.json)指 Windows 上 Chromium 143.0.7499.4 访问隔离 Linux 后端。跨日后用同一生成器另建 2027-01-01 业务样本，未改原测评集。1366×768 和 390×844，按身份隔离会话。1001 创建 2,000 元申请，[识别失败并移除](../output/playwright/s16-08/s16-ocr-3acaa3398af1/02-rejected.png)、[核对](../output/playwright/s16-08/s16-ocr-3acaa3398af1/03-checked.png)、再上传后 6 张中 4 张入审 2,450 元，日期错误与同批重复各拒一张。2001、4001 各批准一次，3001 模拟付款一次。1001 回查占用 2,450、余额 −450。数据库实绩与付款快照一致。
- [窄屏回查](../output/playwright/s16-08/s16-ocr-3acaa3398af1/06-mobile.png)与[缺模型降级](../output/playwright/s16-08/s16-ocr-3acaa3398af1/08-no-model.png)通过。加载反馈、双击仅一次写入、同名迟到请求、键盘焦点、Esc、滚动、刷新、服务重启、跨员工和纯管理员原件与详情拒绝、撤销会话后卸载均通过。慢请求仅延迟真实请求，未替换识别结果。未记录非预期控制台错误或异常响应。
- [固定四票 30 项](../output/playwright/s16-06/20270101-s16-users-94dd1bea87/checks.json)使用本批专属样票，另有[审计 7 组](../output/playwright/s16-06/20270101-s16-users-94dd1bea87/audit.json)。申请 1,800，火车 528.50、机票 1,021.50、住宿 450 合计 2,000，历史票 260 拒收，住宿超限 150、预算超额 200 分列。基线待付 0、已付 2,260。逐步核对页面、接口、审批实绩、付款、预算台账与看板，差额均 0 分。

|身份与操作|下一状态|占用 / 余额|待付 / 已付增量|
|---|---|---:|---:|
|1001 提交|2001 复核|0 / 1,800|0 / 0|
|2001 填意见批准|4001 终审|0 / 1,800|0 / 0|
|4001 填意见批准|3001 待付款|2,000 / −200|+2,000 / 0|
|3001 模拟付款|1001 可查已打款|2,000 / −200|0 / +2,000|

- [独立权限及补正 10 组](../output/playwright/s16-07/20270101-s16-07-ed69d90060/checks.json)覆盖非指定人员拒绝、撤权、退回重提、终审作废、历史已付快照不变。全量另含匿名、过期、停用、CSRF、重放和篡改核对信息。专项 22，QA 113/113（原 91 加解析与故障 21、业务接口 1）。前端新目录构建通过，仍有大包警告。Windows 专项、全量、固定四票、权限及 Linux 样本和浏览器共六批业务库、检查点 integrity_check 均 ok，foreign_key_check 无异常。git diff --check 通过。

## 复现

在仓库根目录单独打开 PowerShell。浏览器脚本通过匿名管道注入随机口令。用新的批次和输出目录，勿复用历史库。

```powershell
. .\scripts\offline.ps1
$py = ".\.venv\Scripts\python.exe"
$run = "fi08-" + [guid]::NewGuid().ToString("N").Substring(0,8)
$d = New-Item -ItemType Directory ".flowinvoice/$run"
& $py -m qa.ocr_samples "$d/samples"
& $py -m pytest qa/test_ocr.py qa/test_business_session.py::test_ocr_review -p no:cacheprovider -q --tb=no --show-capture=no
& $py -m pytest qa -p no:cacheprovider -q --tb=no --show-capture=no
& $py -m pip check
npm.cmd --prefix frontend run build -- --outDir "../.flowinvoice/$run/web"
node qa/browser_session.cjs "$d/web" --audit --dashboard
node qa/browser_session.cjs "$d/web" --delivery
git diff --check
```

Linux 复现使用独立的 `fi08-xxxxxxxx` WSL2 实例。按上述版本在 `/opt/ocr` 建 venv，安装 Dockerfile 的系统依赖和服务端依赖。将 app、scripts/seed_demo.py、scripts/server.py、scripts/offline/sitecustomize.py、qa/ocr_*.py、当批 samples 和 web 放到全新 /srv/flow，创建 UID/GID 10001 的 flow 用户，授权其写 .flowinvoice、results 和自己的缓存。官方模型包放在 /srv/models。以下在该专用实例中执行，每次 isolated 调用创建新容器。

```bash
cd /srv/flow
isolated() {
  unshare --ipc --uts --mount --pid --fork --mount-proc --net \
    setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs \
    env -i HOME=/home/flow PATH=/opt/ocr/bin:/usr/bin:/bin LANG=C.UTF-8 TZ=Asia/Shanghai \
    PYTHONPATH=/srv/flow/scripts/offline PYTHON_DOTENV_DISABLED=1 PYTHONDONTWRITEBYTECODE=1 \
    HF_HUB_OFFLINE=1 FLOWINVOICE_OCR_OFFLINE=1 OPENBLAS_NUM_THREADS=1 "$@"
}
isolated bash -ec 'cd ~/.paddlex; mkdir official_models
for t in det rec; do
  m=PP-OCRv5_server_$t
  mkdir "official_models/$m"
  tar -xf "/srv/models/${m}_infer.tar" --strip-components=1 -C "official_models/$m"
done'
isolated python -m pip check
isolated python -m qa.ocr_samples samples --measure results/first.json
isolated python -m qa.ocr_samples samples --measure results/restart.json
isolated python -m qa.ocr_matrix samples results/verified.json
```

最后回到同一离线 PowerShell，使用已准备好的专用发行版名称运行 `node qa/browser_ocr.cjs $run "$d/samples"`。浏览器事前申请要求当天或未来日期，跨日须另建当天业务样本。生成图使用 Windows 微软雅黑，也可通过 --font 指定本机中文字体。测试结果与字体、版本和资源负载相关。
