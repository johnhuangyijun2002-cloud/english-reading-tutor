# Contextia

基于文章精读积累生词和语法的工具。不做刷题，只做"划词/划句 → AI 解释 → 长期存档"。

## 当前功能

- 粘贴文本 / 上传 PDF 或 DOCX / **输入网址自动抓取正文**(点"添加文章"里的"网址导入"标签，对 BBC、The Guardian 等新闻网站支持较好，会自动跳过导航栏、广告、推荐阅读等噪音)。PDF/DOCX 上传后台会直接提取正文，跟粘贴文本、网址导入用同一套阅读界面，样式统一；扫描版 PDF(没有文字层，纯图片)提取不出内容会提示失败
- 划中一个**单词** → 弹出"记录生词"按钮 → 调用你在设置里配置的 AI 服务商生成释义/音标/词性 → 存入数据库(主账号还会同步到 Google Sheet「生词」表)
- 划中一句/一段**句子** → 弹出"AI 解析句子"按钮 → 调用 AI 做语法/语义解析 → 存入数据库(主账号还会同步到 Google Sheet「句子笔记」表)
- 右侧「历史记录」侧栏只显示**当前打开这篇文章**保存过的生词/句子笔记（按 `source_doc` 过滤），切换文章、刷新页面或重新打开都会自动对应到那篇文章，不会跟别的文章混在一起
- **新闻来源勾选**：在「AI 推荐」和「母语新闻」面板里展开"新闻来源"，按来源(BBC、Guardian、The Conversation 等)和话题勾选，按学习语言分别保存；来源清单在 `backend/main.py` 的 `LANGUAGE_SOURCES`
- **论文版式**(阅读页 Aa 面板)：正文排成双栏论文的样子，大标题换成真实的生物论文题目，文章自己的标题在下面；右侧历史记录收成一条窄边
- **「AI 推荐」**：自动拉取新闻标题，交给 AI 按"难度匹配、话题不重复"筛出几篇，每篇带话题标签、难度标注和一小段真实原文摘录。每张卡片两个按钮：「去原文阅读」跳转到源网站；「现在阅读」(确认后)把这一篇存成你自己账号里的正式文章，直接在阅读器打开，正文下方异步生成 AI 摘要，阅读器顶部固定显示"原文来自 X · 查看原文"。合规处理：抓取前检查目标站点 robots.txt，明确禁止的不抓；`/api/fetch-url` 每天 20 次限流；BBC 系源只存文章不生成摘要(其 robots.txt 明确禁止做摘要)；`BLOCKED_SOURCE_DOMAINS` 环境变量可以随时屏蔽某个来源(版权方下架用，见 `mobile/README.md`)。难度按 CEFR 分级（A1-C2），每个用户按"学习语言"分别设置自己的真实水平（在「AI 推荐」面板里的下拉框选，存在 `user_language_level` 表），改了水平会立刻按新水平重新生成推荐。结果默认缓存 3 小时；想换一批就点"换一批"
- **「母语新闻」**：按账号的界面语言（`ui_language`）自动抓对应语言的新闻，用来配合沉浸模式当母语素材，不需要额外配置、不调用 AI（母语内容不需要 AI 判断难度）。点"读这篇"会直接导入文章并自动打开沉浸模式
- **沉浸模式**：打开一篇你能流畅阅读的语言写的文章后，可以在阅读设置里开启，把其中一部分内容按可调节的比例替换成目标学习语言的词/短语，达到"沉浸式"学习的效果；替换比例、要不要排除专有名词都能调
- **间隔重复复习**：简化版莱特纳盒子（Leitner box），标"认识"间隔变长、标"不认识"打回第一级；复习卡片正面是词，翻面看释义/音标/词性/例句，支持发音朗读（`Web Speech API`，浏览器不支持的话按钮自动隐藏）
- **生词/句子笔记可以直接改**：生词本、历史记录里每条记录旁边都有「编辑」按钮——生词能改单词本身、释义、例句、其他形态；句子笔记能改句子原文和解析内容，AI 解析得不准或者想自己补充笔记都不用删了重存
- **打卡连续天数 + 个人学习统计**：顶栏有个"连续 N 天"的小徽章，点开"学习统计"面板能看到近 7 天活跃情况、累计生词/文章数、近 14 天复习正确率趋势
- **全文朗读**：文章详情页可以让浏览器把整篇文章念出来（同样基于 `Web Speech API`）
- 划词提取"所在例句"时会识别常见缩写词（Mr. / U.S. / etc. 等）和小数点，不会在缩写处误断句
- 文章正文里，已经存过的生词会自动加绿色下划线高亮，一眼看出哪些是学过的词
- 存生词时会先查重（不区分大小写），同一个词已经存过会提示"已存过"，不会在 Sheet 里堆出重复行
- 阅读区改版：文章顶部显示标题、来源链接（网址导入的文章可以点回原网站）、预计阅读时长和字数；顶栏右上角的「Aa」按钮可以调字号（小/中/大/特大）、正文宽度（窄/中/宽）、字体（无衬线/衬线），偏好会记在浏览器本地，下次打开自动生效；顶部有一条细的阅读进度条，滚动文章时实时显示读到哪了
- 划词/划句解析失败（网络问题、AI 接口报错等）会显示"重试"按钮，不用重新划一遍
- 顶栏标题旁边显示本月 AI 用量：网页版显示按公开价估算的花费，iOS 只显示调用次数(避免让人误以为在付费)
- 顶栏「生词本」按钮：打开后默认显示**全部**生词/句子笔记（不受当前打开哪篇文章限制），也可以在里面继续输入关键词过滤，点结果能直接跳转到对应文章；顶部工具栏能把当前搜索结果**导出成 CSV**（可以导入 Excel/Anki 等工具；iOS 上保存到「文件」App 的 Contextia 文件夹），也能点「Select」进入批量选择模式，勾选多条后一次性批量删除
- 生词本、当前文章的历史记录里，每条记录右下角都有「删除」按钮，存错的生词/句子笔记可以直接删掉；已同步过 Google Sheet 的记录，本地删除后 **Sheet 里对应的那一行不会自动跟着删掉**（Sheet 表没有唯一 ID 可以精确匹配删除的那一行），需要的话去 Sheet 里手动删
- 文章正文里点一下已经高亮的生词（绿色下划线那种），会弹出当时存的释义/音标/词性/例句，不用再去生词本里翻；弹窗里也能直接删除这个生词
- **多人账号**：支持给几个朋友一起用同一份部署，自己注册用户名密码就能进（没有任何格式限制），也可以用 Google 账号一键登录；每个人的文章/生词/句子笔记互相看不到对方的（细节见下面「多人使用」一节）
- **AI 服务商可选、自己填 key**：顶栏右上角的设置按钮进设置，能选 DeepSeek / OpenAI / Claude / Gemini 中的一个，每个人在自己账号下填自己的 key，谁的 key 谁付费，跟别人无关；填进去的 key 在数据库里是**加密存储**的，不是明文
- **免费试用额度**：如果站长配置了公共体验 key（`HOUSE_AI_API_KEY`），每个账号不用填自己的 key，每天有 30 次免费 AI 调用（每天重置；全站共用 `HOUSE_MONTHLY_BUDGET_USD` 月预算上限）；网页版用完后可以改填自己的 key，iOS 原生壳里整个隐藏了填 key 的入口（Apple 3.1.1），用完只提示明天重置；没配置公共 key 的话用户必须自己填 key
- **数据同步**：设置里可以连接 Notion，存下的生词/句子笔记会自动变成你选定页面下的子页面；主账号还可以同步到 Google Sheet
- **账号数据**：设置 → 账号管理里能导出全部数据(JSON)和删除账号(连同所有数据永久删除)；iOS 上导出文件保存到「文件」App
- **数据库**：账号、文章、生词、句子笔记都存在 Postgres 里（不再是本地 JSON 文件），支持部署到 Railway / Supabase 这类托管平台
- **安全加固**：注册/登录/改密码等接口有访问频率限制，防止被刷；可选接入 Cloudflare Turnstile 人机验证（不配置的话默认跳过，见下文）
- **界面多语言**：顶栏能切换英文/中文/韩文界面（默认英文，定位是通用语言学习平台，不是只给学英语的工具）；第一次打开会弹一个语言选择器，选一次之后记住，不会每次都弹；"学习语言"跟"界面语言"是分开的两个概念——目前粘贴文章/设置面板里的"学习语言"下拉框支持**英/日/韩/法/西/德 6 种**，AI 解释用的语言也能单独设置（跟随界面语言，或固定用中文/英文）
- 设置里能修改密码、改用户名；用 Google 登录建的账号本来没有密码，这里显示的是"设置密码"，设置完之后这个账号也能用用户名密码登录了
- 导航栏只常驻「阅读器/AI推荐/文章管理/升级到Pro/更多」5 个入口，生词本搜索、母语新闻、复习、统计、设置、站长统计都收进点"更多"才展开的小菜单里，避免图标堆太多（桌面端竖栏太长、手机端底部 Tab 栏太挤）；新用户第一次进阅读器主界面，导航栏会依次高亮 AI 推荐/文章管理/更多 三个入口配一句话说明，点一次 Skip 或走完就不会再弹（存在浏览器 `localStorage` 里）
- **站长专属统计页面**：只有主账号导航栏能看到「Site Stats」，展示全站总用户/文章/生词数，以及近 14 天每日新增注册、每日活跃用户的柱状图，用来看发布之后有没有真实效果；后端也做了服务端校验，非主账号直接调接口会被拒绝（403）
- **「升级到 Pro」入口（仅网页版）**：网页版还在变现验证阶段，没有真实付费墙——能登记邮箱到等待名单，站长配置了 `STRIPE_SUPPORT_LINK_URL`（Stripe Payment Link）的话还会显示一个完全自愿、不解锁任何功能的支持入口。**iOS App 目前完全不显示 Pro 入口、没有内购**(`IAP_SUBMISSION_ENABLED = false`，内购代码保留，等营业资格问题解决再开)，详见 `mobile/README.md`

后续阶段计划：照片 OCR 导入。

## iOS App(上架 App Store)

`mobile/` 目录是把这个网页应用用 [Capacitor](https://capacitorjs.com/) 包一层原生壳，目标是上架 App Store。包含 Sign in with Apple、本地推送通知（复习提醒）、离线缓存、Apple 内购（StoreKit，目前未开启）这几块，有 CI(`.github/workflows/ios-build.yml`、`android-build.yml`)验证编译，`ios-release.yml` 手动触发打包上传 TestFlight。

iOS 版和网页版的差异(都是为了 App Store 审核)：
- 没有广告，也不含任何广告/分析 SDK(AdMob 已彻底移除)，不弹追踪授权
- 不显示"填自己的 AI key / 中转站"设置，AI 只走站长提供的每日免费额度(每人每天 30 次)，用完提示明天重置，不提示任何付费替代方案
- 不显示 Pro 入口、没有内购
- 登录页用苹果官方 Sign in with Apple JS 渲染按钮(深色模式自动白色、文字跟随界面语言)，点击仍走后端 OAuth 流程(系统浏览器)
- 打印按钮隐藏(iOS WebView 不支持 `window.print()`)，导出数据/CSV 保存到「文件」App
- 首次使用 AI 功能前弹出 AI 数据授权说明(发送什么、发给谁)**当前进度、卡在哪、接下来按什么顺序做——都写在 [`mobile/README.md`](mobile/README.md) 最上面的"上架进度"一节**，新开一个会话直接看那一节就有完整上下文，不需要翻聊天记录。

## 部署到 Railway(推荐,给朋友用的正式部署方式)

1. 把这个仓库连到 [Railway](https://railway.app/)，选 `Dockerfile` 构建方式（仓库根目录已经有写好的 `Dockerfile`）
2. 加一个 Postgres 插件（Railway 自带的，或者用 [Supabase](https://supabase.com/) 之类的外部 Postgres 都行），拿到连接串
3. 参考仓库根目录的 [`.env.example`](.env.example)，在 Railway 项目的环境变量面板里配置：
   - `DATABASE_URL`（必填，上一步拿到的 Postgres 连接串）
   - `ENCRYPTION_KEY`（必填，生成方式见 `.env.example` 里的注释：`python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`）
   - 其余（Google OAuth、Apple 登录、Turnstile、Sheets 同步、Notion 同步、免费试用额度、Pro 支持链接、审核账号白名单 `REVIEW_ACCOUNT_USERNAMES`、来源屏蔽名单 `BLOCKED_SOURCE_DOMAINS`）都是可选，不配就是对应功能关闭，不影响核心功能
4. 部署完成后，打开网址会先看到落地页，点 "Get Started" 进到 `/app.html` 自己先注册一个账号，会自动成为"主账号"

## 部署到 Render 免费版(只给自己用、不想付服务器费用时)

数据库继续用原来的 Supabase，不用搬数据；代码也不用改，Render 直接用仓库里的 `Dockerfile`。**先在 Render 上确认能用，再停 Railway**，两边可以同时开着连同一个数据库。

1. Railway → 服务 → Variables → Raw Editor，切到 ENV 格式，全部复制(里面有密钥，不要发给别人，也不要存进仓库)
2. [Render](https://dashboard.render.com/) 用 GitHub 登录 → New → Web Service → 选这个仓库，然后设置：
   - Language 选 **Docker**，Branch 选 `master`
   - Region 选 **Singapore**(离数据库所在的首尔最近，创建后不能改)
   - 计算规格选 **Free**
   - 环境变量：用 `.env` 批量导入，粘贴第 1 步复制的内容；如果里面有 `PORT` 或 `RAILWAY_` 开头的变量，删掉
3. 检查两个关键变量：
   - `ENCRYPTION_KEY` 必须跟 Railway 上完全一样，不然已保存的 AI Key 解不开
   - `DATABASE_URL` 的主机名要是 `...pooler.supabase.com`。如果是 `db.xxx.supabase.co`，去 Supabase → Connect 换成 Session pooler 的连接串(直连地址只支持 IPv6)
4. 部署完成后会得到 `https://xxx.onrender.com`，把新域名加到用到的后台：
   - Google Cloud Console 的重定向 URI：`https://xxx.onrender.com/api/auth/google/callback`
   - Cloudflare Turnstile(配了的话)：Widget 的域名列表，不加的话登录会被拦
   - Apple 登录：Services ID 的域名和 Return URL `https://xxx.onrender.com/api/auth/apple/callback`
   - Notion 集成：`https://xxx.onrender.com/api/integrations/notion/callback`
5. 用新网址登录，确认文章、生词、AI 解析都正常，再去取消 Railway

免费版的限制：15 分钟没人访问会休眠，下次打开要等约 1 分钟；CPU 只有 0.1 核，导入长 PDF 会很慢；Supabase 免费版连续 7 天没有活动仍会暂停。iOS App 和 Android APK 写死了 Railway 的网址(`frontend/native-config.js`)，停掉 Railway 后要改成新网址重新打包才能继续用。

## 本地开发(可选)

**Windows(PowerShell)：**

```powershell
cd backend
venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

以后不想每次敲命令，直接双击 `backend\start.bat` 就行，会自动开好服务器并打开浏览器。

**Linux / Mac：**

```bash
./backend/start.sh
```

会自动建虚拟环境、装依赖、在 `http://127.0.0.1:8000` 启动服务。

打开浏览器访问 `http://127.0.0.1:8000`，会先看到产品介绍落地页——点 "Get Started" 才会进到 `http://127.0.0.1:8000/app.html`，也就是真正的阅读器，会看到登录框，第一次用点"注册新账号"，用户名密码自己随便定，没有任何格式要求。本地开发同样需要按下面的说明配一个 `backend/.env`（至少要有 `DATABASE_URL` 和 `ENCRYPTION_KEY`，本地可以自己装一个 Postgres，或者用 Docker 起一个临时的）。

## 多人使用(自助注册)

谁都能自己在登录框里点"注册新账号"，用户名密码随便填，每个账号的数据完全独立、互相看不到。**第一个注册的账号自动成为"主账号"**——只有主账号能开 Google Sheets 同步（因为现在只配了一个 Sheet，其他人的生词不该跑进你的表里）。所以自己部署好之后，第一件事就是自己先注册一个账号占住"主账号"的位置。

给朋友用的话，把网址发给对方，让对方自己点"注册新账号"就行，不用你插手。每个人登录后要自己去设置里选服务商、填自己的 API Key(如果站长配了免费试用额度，每天 30 次 AI 调用不填 key 也能用)，不填的话划词解析、AI 推荐这些功能用不了。设置面板里主账号能看到"已注册用户"列表，方便知道都有谁在用。

所有账号信息存在 Postgres 数据库里（密码是加盐哈希存的，不是明文；每个人的 AI API Key 用 `ENCRYPTION_KEY` 加密后存储，不是明文）。想删掉一个账号，去设置里用账号自己的"注销账号"功能，或者直接连数据库删对应的行。

> 如果你是从更早的本地 JSON 存储版本升级上来的：程序启动时会自动把 `data/users.json` 等旧数据一次性迁移进 Postgres（包括把明文 AI Key 补上加密），迁移结果会打印在服务器启动日志里，迁移完之后 `data/` 目录就不再使用了。

## 配置 Google 登录(可选)

不配置的话，登录框里"用 Google 登录"这个按钮点了会提示还没配置，不影响用户名密码登录/注册。想开的话：

1. 去 [Google Cloud Console](https://console.cloud.google.com/) 建一个项目(或用现有的)
2. 左侧菜单找到 **API 和服务 → OAuth 同意屏幕**，"用户类型"选**外部**，发布状态保持**测试**就够用(不用走 Google 的应用审核)；**测试用户**这一栏要把每个朋友的 Google 邮箱加进去，不然他们登录会被 Google 拦下
3. **API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID**，应用类型选**Web 应用**，"已获授权的重定向 URI"加两条：
   - `http://127.0.0.1:8000/api/auth/google/callback`(本地开发用)
   - `https://<你的线上网址>/api/auth/google/callback`(部署上线之后用，把域名换成实际的)
4. 建好之后会拿到 **客户端 ID** 和 **客户端密钥**，按 `.env.example` 填进 `.env`（本地）或 Railway 的环境变量（线上）：
   ```
   GOOGLE_CLIENT_ID=你的客户端ID
   GOOGLE_CLIENT_SECRET=你的客户端密钥
   ```

用 Google 登录进来的账号，第一次是自动建的（名字用 Google 账号的名字），本来没有密码，可以去设置里补一个，这样以后也能用用户名密码登录，不一定非得每次都走 Google。

## 配置 Turnstile 人机验证(可选)

不配置的话，注册/登录接口默认跳过人机验证，只靠访问频率限制防刷。想开的话：

1. 去 [Cloudflare Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile) 建一个 Widget，绑定你的域名，拿到 **Site Key** 和 **Secret Key**
2. 按 `.env.example` 填进 `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`
3. 本地测试不想申请真账号的话，Cloudflare 官方发布了公开的测试专用密钥，任何域名(包括 `localhost`)都能用：
   - 永远验证通过：Site Key `1x00000000000000000000AA`，Secret Key `1x0000000000000000000000000000000AA`
   - 永远验证失败：Site Key `2x00000000000000000000AB`，Secret Key `2x0000000000000000000000000000000AA`

## 配置 Google Sheets 同步(可选，只有主账号能用，必须手动做这一步)

先自己新建一个 Google Sheet 用来存生词（随便起个名字，比如"英语学习生词本"），然后按下面步骤把它接上，全程只需要复制粘贴，大概 3 分钟：

1. 打开你新建的这个 Google Sheet
2. 顶部菜单点 **扩展程序 → Apps Script**，会打开一个新标签页的代码编辑器
3. 编辑器里默认会有一段 `function myFunction() {}` 的占位代码，**全选删除**
4. 打开本项目里的 [`apps_script/Code.gs`](apps_script/Code.gs) 文件，把里面的全部内容复制，粘贴进 Apps Script 编辑器
5. 把第一行 `var TOKEN = "..."` 里的占位符换成你自己随便打的一串字符（比如去 [随机字符串生成器](https://www.uuidgenerator.net/) 生成一个），这是用来防止陌生人乱写你的表格的密钥，一定要自己换一个，不要用仓库里的占位值
6. 点编辑器左上角的保存图标(或按 `Ctrl+S`)
7. 点右上角蓝色 **部署 → 新建部署**
   - 点齿轮图标选择类型：**Web 应用**
   - 执行身份：**我**
   - 有权访问的用户：**所有人**
   - 点 **部署**，如果出现"未验证应用"的警告页面，点 **高级 → 转至(项目名)(不安全)** 继续（这是正常的，因为是你自己写的脚本，不是第三方应用）
8. 部署完成后会给你一个 **网络应用网址**(一长串 `https://script.google.com/macros/s/.../exec`)，复制它
9. 按 `.env.example` 把这个网址填进 `SHEETS_WEBHOOK_URL`，再把第 5 步里你自己设的那个 token 填进 `SHEETS_TOKEN`（两边要填一样的值）

配好之后，还要用主账号登录网站，去设置里把「同步到 Google Sheet」的开关打开(默认是关的)——做完这两步，以后每次主账号记录生词/句子笔记才会自动同步进 Sheet。朋友账号看不到这个开关，不用管这一步。

## 目录结构

```
backend/          FastAPI 服务 + 多 AI 服务商调用 + PDF/DOCX 解析 + Postgres 存储 + Google Sheets 同步
  start.bat       Windows 本地启动脚本
  start.sh        Linux/Mac 本地启动脚本
frontend/         静态前端，无构建工具
  index.html      产品介绍落地页(纯英文，独立静态页，不接入下面的 i18n 系统)，`/` 默认显示这个
  app.html        阅读器主应用(粘贴文本 / 网址导入 / PDF / DOCX 统一渲染成同一种网页阅读样式，划词/划句交互，登录/注册也在这个页面)，路径是 `/app.html`
  i18n/           app.html 的界面文案(en.json / zh.json / ko.json)，落地页/法律条款页不用这套
  privacy.html    隐私政策(App Store / Google OAuth 审核需要；改功能涉及数据收集时要同步改这里和 App Store Connect 的 App 隐私问卷)
  terms.html      服务条款(含第三方文章与版权方下架联系方式)
  support.html    支持页 / 常见问题(App Store 的 Support URL)
apps_script/      Google Sheets 的 Apps Script 代码，需要手动部署一次(见上文)
mobile/           iOS App(Capacitor 套壳)，上架 App Store 用；进度和接下来要做什么见 mobile/README.md 最上面那节
.github/workflows/ios-build.yml      用云端 Mac 编译验证 mobile/ios 工程的 CI
.github/workflows/android-build.yml  编译验证 mobile/android 工程的 CI
.github/workflows/ios-release.yml    手动触发：签名打包并上传 TestFlight(改了 frontend/ 或 mobile/ 之后要跑一次)
DESIGN_GUIDELINES.md  UI 设计约定(比如"禁止用 emoji 当图标")，改前端界面之前先看一眼
.env.example      环境变量模板，复制成 backend/.env(本地) 或填进部署平台的环境变量面板(线上)
Dockerfile        Railway 等平台的容器构建文件
data/             仅在从旧的本地 JSON 存储版本升级时，服务启动时读取一次性迁移到 Postgres，之后不再使用
```
