# minerva-mcp

[English](README.md) | **简体中文**

非官方的利兹大学 Minerva（Blackboard Learn Ultra）和 Gradescope 工具，包含一个 MCP 服务器和一个命令行工具。思路参考 [campus-cli](https://github.com/alejooroncoy/campus-cli)：你在真实浏览器里自己登录，工具复用这个会话。Minerva 的数据来自 Blackboard 的 REST API。Gradescope 没有给学生开放的 API，所以用的是它网站本身调用的页面和 JSON 接口。

Minerva 还支持向 Ultra 作业提交文件或文字。Gradescope 还支持上传和重新提交（代码作业也可以直接从已关联的 GitHub 或 Bitbucket 仓库提交）、作答在线作业、给 PDF 的每道题分配页面、把以前的某次提交设为当前有效提交、增删小组成员、提交和修改重评申请，整个项目里会改动数据的只有这些操作。

## 安全性

- 登录在系统默认浏览器里进行，支持 Edge、Chrome、Brave 等 Chromium 内核的浏览器。密码和 MFA 都由你自己在浏览器里输入，代码接触不到，除非你选择保存密码（见下一条）。
- 保存密码是可选的（`npm run save-password`）。密码存进操作系统自带的加密凭据库（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service），不会写进本项目的任何文件，只会填进 Microsoft 自己的登录页。MFA 始终由你自己完成。注意：以你的身份运行的其他程序（包括能执行命令的 AI Agent）有可能读到这个凭据库，介意的话就不要保存。
- 可选的终端登录（`--terminal`）：你在终端里输入密码，它被直接填进隐藏窗口里 Microsoft 自己的表单，不会记录或发往别处；MCP 工具也从不接收密码。
- 每个已保存的账号都有自己的专用浏览器配置（`~/.minerva-mcp/accounts/<账号>/browser-profile`），和你日常用的配置分开。工具不会读取你平时浏览器里的 cookie 或保存的密码。
- 会话按账号保存在 `~/.minerva-mcp/accounts/<账号>/`（`session.json` 和 `gradescope-session.json`），多个人的登录状态不会混在一起，也都不在项目目录里。
- 请求只发往 `minerva.leeds.ac.uk` 和 `www.gradescope.com`。文件下载跳转到 Blackboard 的文件域名，或 Gradescope 带签名的存储链接（`*.amazonaws.com`）时，会去掉 cookie。唯一的例外是更新检查：每次启动向 `api.github.com` 发一个请求，不带 cookie，也不带账号信息（见[更新](#更新)）。
- Minerva 只发 GET 请求，例外只有作业提交（`minerva submit`）。Gradescope 也只发 GET 请求，例外只有 `submit`、`answer`、`select-pages`、`activate`、`add-member`、`remove-member` 和 `regrade`：
  - 在 CLI 里，这些命令都会先显示要做什么，问你 `[y/N]`，确认后才发送。加 `--dry-run` 则只显示计划，不发送。
  - 在 MCP 里，每次调用写工具都必须带 `confirm: true`，不带就不会发送。工具说明里要求 Agent 先给你看 dry-run 的结果，得到你的同意后才能发送。
- 最近一次 Gradescope 查询的结果（可能包含成绩和反馈）保存在 `$TMPDIR/minerva-mcp/gradescope-last-output.json`，只有你本人能读，下一次查询会覆盖。
- 没有任何遥测。

## 使用

以下命令都要在本文件夹里运行（先 `cd` 进来）：

```bash
npm install
npm run login              # 弹出浏览器，登录 Minerva，成功后窗口自动关闭
npm run login:gradescope   # 登录 Gradescope（选 School Credentials → University of Leeds，或从 Minerva 里点开任意 Gradescope 链接）
npm run check              # 打印你的名字和当前课程列表
```

两个登录命令都会打开你的默认浏览器。Gradescope 会直接跳到利兹大学的单点登录，用的是和 Minerva 同一个 Microsoft 账号。所以只需登录一次：登录其中一个后，另一个会马上用同一个 Microsoft 登录静默登上。

不想每次输密码，可以给每个账号保存一次：

```bash
npm run save-password      # 输入时不显示；加 -- --account 账号名 指定账号
npm run forget-password    # 删除已保存的密码
```

之后登录窗口会自动填好用户名和密码，你只需要通过 Duo 验证。保存的密码只会尝试一次：如果 Microsoft 不接受（比如你改过密码），它会被删除，由你手动登录。后台静默续期不会用到它，所以不会突然收到 Duo 推送。Linux 需要有正在运行的 Secret Service，比如 GNOME Keyring 或 KWallet。

会话几个小时后就会过期，但一般不需要你重新登录：

- **静默续期**：每次登录都会先在后台的隐藏窗口里尝试。只要 Microsoft 还记得你（“保持登录”），几秒内就能续上，不会弹出窗口。
- **CLI**：`minerva` 和 `gradescope` 命令发现会话过期时，会先静默续期，再自动重试。如果需要你亲自登录，会先问你要不要打开登录页。
- **终端登录**：在服务器上或通过 SSH 时，可以不开窗口登录，见下文。
- **Agent**：MCP 工具发现会话过期时，服务器会先用该账号的浏览器配置静默续期，再把这次调用重跑一遍，你通常察觉不到。（会改动数据的工具，比如提交作业，不会自动重跑，由 Agent 再调用一次。）只有静默续期不成功时，工具才会报告会话过期，Agent（任何 MCP 客户端）再自己调用 `minerva_login` 或 `gradescope_login`。需要你操作时，学校的登录页会在默认浏览器里打开，Agent 会提示你完成登录。

### 多个账号

每个账号单独保存：它的 Minerva 会话、Gradescope 会话和专用浏览器配置都放在 `~/.minerva-mcp/accounts/<Minerva 用户名>/` 里。登录一个人不会碰到另一个人的登录状态。

```bash
npm run login                              # 第一个账号（以你的 Minerva 用户名命名）
npm run login -- --new-account             # 登录另一个人，保存为新账号
minerva accounts                           # 列出已保存的账号
minerva upcoming --account ab12cd          # 某条命令用指定账号（也可以设置 MINERVA_ACCOUNT）
```

- 只保存了一个账号时，所有操作都用它。
- 保存了多个账号又没指定时，在终端里运行的命令会问你用哪个；没有终端时会停下，要求加 `--account`。
- 在 MCP 里，服务器会通过客户端自己的询问框问你（客户端需支持 MCP elicitation），你的选择在本次会话内一直有效。客户端不支持时，Agent 会被要求先问你，再带上 `account` 调用。`minerva_list_accounts` 和 `minerva_select_account` 用来列出和切换账号。
- 给已有账号登录时，如果登进去的是另一个人，会被拒绝，所以一个账号的目录里不会混进别人的会话。
- 旧版本保存的会话，会在新版本第一次运行时自动挪进 `accounts/<用户名>/`。

### 在终端里登录

```bash
npm run login -- --terminal                 # Minerva
gradescope login --terminal                 # Gradescope
npm run login -- --terminal --mfa passcode  # 输入 Duo 验证码，而不是批准推送
```

浏览器在后台无窗口运行。终端会依次询问学校用户名（`ab12cd` 会自动补成 `ab12cd@leeds.ac.uk`）和密码，然后 Duo 向你的手机发送推送；如果 Duo 显示数字，终端会告诉你在 Duo Mobile 里输入哪个。`--mfa` 可选 `push`（默认）、`passcode`（Duo Mobile 或硬件令牌）、`sms`、`call`。推送超时后可以重试或改用验证码。它会对“保持登录状态”和 Duo 的“这是你的设备吗？”选“是”，所以之后的登录通常能静默续期。

在没有显示器的 Linux 上会自动使用终端登录。如果没装 Edge 或 Chrome，先在本目录运行一次 `npx playwright-core install chromium`。

## Gradescope 命令行

在本文件夹里运行一次 `npm link`，之后在任何目录都能用 `gradescope` 命令。也可以直接运行 `node src/cli.js`。

```bash
gradescope login                                  # 登录（等同于 npm run login:gradescope）
gradescope upcoming --days 14                     # 本学期快到期的作业
gradescope assignments COMP3620                   # 每个作业的状态、分数和截止时间
gradescope grades COMP3620                        # 各项分数和总分
gradescope submit COMP3620 Perceptron perceptron.py --wait   # 上传，并等待 autograder 跑完
gradescope results COMP3620 Perceptron            # autograder 每个测试的结果和输出
gradescope comments COMP3620 Perceptron           # rubric、评语、重评对话
gradescope history COMP3620 Perceptron            # 你对这个作业的所有提交
gradescope pages COMP3620 "Lab 2"                 # 每道题分配了 PDF 的哪几页
gradescope download COMP3620 "Lab 2" --kind graded   # 保存批改后的 PDF（original、graded 或 code）
gradescope online COMP3630 "Quiz 3"               # 在线作业的题目、选项和你已保存的答案
gradescope answer COMP3630 "Quiz 3" 1.1="P -> P" 2=3 3='["A","C"]'   # 保存答案（2=3 表示第 3 个选项）
gradescope repos                                  # Gradescope 能从哪些 GitHub 仓库提交
gradescope submit COMP3620 Perceptron --repo me/perceptron --branch main   # 从 GitHub 提交代码
gradescope select-pages COMP3620 "Lab 2" 1.1=1-2 1.2=3 2=4,6   # 分配页面（没列出的题保持不变）
gradescope activate COMP3620 Perceptron 123456789 # 把以前的某次提交设为当前有效提交
gradescope members COMP2850 "Team Project"         # 小组提交里有哪些人
gradescope add-member COMP2850 "Team Project" "Ada Lovelace"   # 加入同学（姓名、邮箱或 ID）
gradescope remove-member COMP2850 "Team Project" me             # 退出小组（或写别人的名字）
gradescope regrade COMP3620 "Lab 2" 1.3 -m "我的答案符合题目 (b) 部分的要求"
```

- `<course>` 可以写课程编号，也可以写模块代码（如 `COMP3620`）。
- `<assignment>` 可以写作业 ID，也可以写作业标题里唯一的一段文字。
- 任何命令加 `--json` 都会输出原始 JSON。其他用法看 `gradescope --help`。

`submit` 支持 Gradescope 的三种上传方式：

- **代码作业**：可以上传任意多个文件。`.zip` 会先在本地解压，再带着目录路径逐个上传，和网页上传完全一样（会跳过 `__MACOSX/` 和 `.DS_Store`）。如果作业确实要求交 zip 本身，加 `--keep-zip`。
- **PDF 作业**：只能上传一个 PDF。如果是不定页数的 PDF 作业，上传后 Gradescope 还需要知道每道题在哪几页：`gradescope pages` 查看，`gradescope select-pages` 分配（也可以打开命令输出的链接在浏览器里分配）。
- **文档作业**：只能上传一个文件。

- **从仓库提交代码**：`--repo owner/name --branch main`（Bitbucket 再加 `--service bitbucket`）。需要先在浏览器里把 GitHub 或 Bitbucket 关联到 Gradescope 一次；如果还没关联，`gradescope repos` 会给出链接。

在线作答的作业（测验）用 `gradescope answer` 作答，先用 `gradescope online` 查看题目。选项可以写原文，也可以写序号（1 是第一个）；多选题写 JSON 列表；有多个作答框的题写 `{"1": …, "2": …}`。没写到的题保留已保存的答案。需要上传文件的题仍然要在浏览器里答。还没开始的限时作业会被拒绝，因为打开它可能就会开始计时；加 `--start-timer` 才会打开。

`gradescope download` 保存到 `~/Downloads/minerva`，不会覆盖已有文件：重名时自动加上 ` (1)`。

## Minerva 命令行

`npm link` 之后也可以直接用 `minerva` 命令。或者运行 `node src/minerva-cli.js`。

```bash
minerva login                                     # 登录（等同于 npm run login）
minerva upcoming --days 14                        # 所有课程里近期要交的项目
minerva submissions COMP3620 CW2                  # 作业的提交设置，以及你的每次提交
minerva submit COMP3620 CW2 report.pdf code.zip --dry-run   # 只显示要发送的内容
minerva submit COMP3620 CW2 report.pdf code.zip   # 作为一次新提交发送（会先确认）
minerva submit COMP3620 CW2 -m "链接：https://…"  # 只交文字
```

- `submit` 适用于没有题目的 Ultra 作业（就是网页上添加文件或文字、再点“提交”的那种）。每运行一次就是一次新提交，所以先用 `submissions` 看看作业允许交几次。
- 文件按原样上传，压缩包不会被解压。
- 带题目的作业、小组作业、需要密码或安全浏览器的作业都会被拒绝，请在浏览器里交。链接到 Gradescope 等外部工具的作业也一样。
- 提交后，命令会检查 Minerva 回执里确实包含上传的文件。

## 更新

MCP 服务器每次启动时，会检查一次 GitHub 上 `main` 分支有没有比当前副本更新的版本。有的话，第一次工具调用的结果里会告诉 Agent 新增了哪些改动，Agent 会向你解释这些改动，并问你要不要更新。只有你同意后才会更新：`minerva_update` 先显示 dry run，再拉取 `main`、切换过去并运行 `npm install`。你原来所在的分支会保留；如果本地的 `main` 有 GitHub 上没有的提交，会先把它保存成一个备份分支。更新完要重启 MCP 客户端。

- 检查只向 `api.github.com` 发一个请求，带上当前副本的提交 ID，不发送任何 cookie 或账号信息。
- 需要是 git 检出的副本（`git clone`）。不是 git 副本的话无法判断版本，也就不会提示更新。
- 设置 `MINERVA_NO_UPDATE_CHECK=1` 可以关闭检查。关闭后仍然可以让 Agent 主动检查（`minerva_check_update`）。

## 注册到 MCP 客户端

大多数 MCP 客户端都支持下面这种 stdio 服务器的 JSON 配置（写在客户端的 MCP 设置文件里，或者项目里的 `.mcp.json`）：

```json
{
  "mcpServers": {
    "minerva": {
      "command": "node",
      "args": ["<本文件夹的绝对路径>/src/server.js"]
    }
  }
}
```

改完后重启客户端。写工具（`minerva_submit` 和会改动数据的 `gradescope_*` 工具）默认就能用，但每次仍要先 dry run，再带 `confirm: true` 才会发送。

## 注册到 Codex

```bash
codex mcp add minerva -- node "<本文件夹的绝对路径>/src/server.js"
```

也可以写进 `~/.codex/config.toml`：

```toml
[mcp_servers.minerva]
command = "node"
args = ["<绝对路径>/src/server.js"]
tool_timeout_sec = 300   # 等待登录或等 autograder 跑完，可能超过 Codex 默认的 60 秒
```

改完后重启 Codex。工具在 Codex 里的用法和在其他 MCP 客户端里一样。保留默认的 60 秒超时也能用，只是 `minerva_login` / `gradescope_login` 会更早返回 `waitingForUser`，调用 `gradescope_get_results` 时 `waitSeconds` 要设在 60 以内。

## MCP 工具

| 工具 | 用途 |
| --- | --- |
| `minerva_list_accounts` | 列出已保存的账号，以及本次会话用的是哪个 |
| `minerva_select_account` | 选定本次会话之后都用的账号（先问过用户） |
| `minerva_check_update` | 检查 GitHub 上有没有新版本，并列出新增的改动 |
| `minerva_update` | 把当前副本更新到最新版（需要 `confirm: true`） |
| `minerva_status` | 检查是否已登录，以及会话何时过期（没选定账号时列出所有账号） |
| `minerva_login` | 续期或重新登录 Minerva；需要你操作时会打开默认浏览器 |
| `minerva_whoami` | 当前用户 |
| `minerva_list_courses` | 课程列表，可按代码或名称筛选 |
| `minerva_list_announcements` | 某门课的公告 |
| `minerva_list_contents` | 课程大纲 / 文件夹内容 |
| `minerva_get_content` | 单个内容的全文、附件和页面内嵌文件列表 |
| `minerva_download_attachment` | 下载附件或内嵌文件到 `~/Downloads/minerva` |
| `minerva_my_grades` | 成绩册：截止日期、提交状态、分数、反馈 |
| `minerva_upcoming_deadlines` | 扫描所有当前课程，列出 N 天内的截止项 |
| `minerva_calendar` | 日历事件 |
| `minerva_list_submissions` | 作业的提交设置，以及你的每次提交（含回执和文件） |
| `minerva_api_get` | 直接 GET 任意 `/learn/api/public/` 接口 |
| `minerva_submit` | 向 Ultra 作业提交文件或文字（需要 `confirm: true`） |
| `gradescope_status` | 检查 Gradescope 是否已登录 |
| `gradescope_login` | 通过 Leeds 单点登录续期或重新登录 Gradescope；需要时会打开默认浏览器 |
| `gradescope_list_courses` | Gradescope 课程列表（按学期，最新在前） |
| `gradescope_list_assignments` | 某门课的作业：提交状态、分数、发布 / 截止 / 迟交截止时间 |
| `gradescope_upcoming` | 本学期 N 天内要交的 Gradescope 作业 |
| `gradescope_grades` | 某门课所有作业的分数和总分 |
| `gradescope_get_submission` | 一次提交的全部信息：分数、rubric、评语、批注、重评对话、autograder；在线作业还包括每道题的题干和你的答案 |
| `gradescope_get_online_assignment` | 在线作业的题目、作答框、选项、已保存的答案和剩余时间 |
| `gradescope_download_submission` | 把你提交的 PDF 或文档、批改后的 PDF，或提交的代码（.zip）保存到 `~/Downloads/minerva` |
| `gradescope_list_repositories` | Gradescope 能用来提交代码的 GitHub 或 Bitbucket 仓库 |
| `gradescope_get_results` | autograder 测试结果；`waitSeconds` 可以等它跑完 |
| `gradescope_get_comments` | 老师的反馈，以及重评申请和老师的回复 |
| `gradescope_list_submissions` | 某个作业的所有提交，标出当前有效的那次，以及哪些可以切换 |
| `gradescope_get_page_selection` | PDF 提交里每道题分配了哪几页，以及还有哪些没分配 |
| `gradescope_list_group_members` | 小组提交里有哪些人、人数上限、还能不能改 |
| `gradescope_submit` | 上传或重新提交，或从仓库提交代码（需要 `confirm: true`） |
| `gradescope_answer_online` | 保存在线作业的答案（需要 `confirm: true`） |
| `gradescope_select_pages` | 给 PDF 的每道题分配页面，即上传不定页数 PDF 之后的那一步（需要 `confirm: true`） |
| `gradescope_activate_submission` | 把以前的某次提交设为当前有效提交（需要 `confirm: true`） |
| `gradescope_add_group_members` | 把同学加入小组提交（需要 `confirm: true`） |
| `gradescope_remove_group_member` | 移除小组成员，或自己退出（需要 `confirm: true`） |
| `gradescope_request_regrade` | 提交或修改重评申请（需要 `confirm: true`） |

Gradescope 工具的返回结果不会被截断，autograder 的输出也是完整的。每次调用 `gradescope_*` 工具，还会把完整结果（或报错）写到 `$TMPDIR/minerva-mcp/gradescope-last-output.json`，下一次 Gradescope 调用会覆盖它。返回结果末尾会附上这个路径，如果客户端把很长的结果截短了，Agent 可以去这个文件里读完整内容。

## 环境变量

- `MINERVA_BROWSER`：登录用的浏览器，可以填可执行文件路径，也可以填通道名（`msedge`、`chrome`）。默认用系统默认浏览器。如果默认浏览器是无法自动化的 Firefox 或 Safari，会改用已安装的 Edge 或 Chrome。
- `MINERVA_MCP_HOME`：会话目录，默认 `~/.minerva-mcp`
- `MINERVA_DOWNLOAD_DIR`：下载目录，默认 `~/Downloads/minerva`
- `GRADESCOPE_SSO_PATH`：Gradescope 学校单点登录的路径，默认是利兹大学的。设为空值则改用 Gradescope 的普通登录页。
- `MINERVA_ACCOUNT`：要用的已保存账号，设置后不再询问。等同于 `--account`。
- `MINERVA_NO_UPDATE_CHECK`：设为 `1` 后，MCP 服务器启动时不再去 GitHub 检查新版本。
- `MINERVA_NO_AUTO_LOGIN`：设为 `1` 后，CLI 和 MCP 服务器都不会在会话过期时自动续期。
- `MINERVA_USERNAME`：终端登录时直接填入的用户名，不再询问。等同于 `--user`。
- `MINERVA_MFA`：终端登录默认的 `--mfa` 方式。

## 已知限制

- 2026-10-16 和 2026-10-21 用学生账号测过：课程、公告、大纲、附件下载、成绩册、截止日期、日历都能用。成绩册只列出已经评分的项目，没评分的项目 `graded` 为 `false`。
- Gradescope 的读取功能在真实的代码、PDF、在线和小组作业上都测过，原始 PDF、批改后的 PDF 和代码的下载也在真实提交上测过。分配 PDF 页面（`select-pages`）真正发送过。其他写操作（包括在线作答和从仓库提交）都只跑过 dry-run，包括各种拒绝情况（作业已关闭、小组已满或已锁定、选项不存在）。它们的请求格式是照着 Gradescope 自己的网页代码写的。
- 从仓库提交只测到了"未关联"这一步，因为没有关联 GitHub 或 Bitbucket 账号。
- Gradescope 不允许学生删除提交。想“撤回”一次提交，可以重新提交，或者把以前的某次提交设为当前有效提交。
- 手上没有带老师批注的样本，所以批注文字的提取是尽量兼容的写法，不保证完整。
- Minerva 提交在 2026-11-04 真实测试过：向一个 Ultra 作业上传文件，从 Minerva 读回的文件和原文件一致。Blackboard 的公开 API 在 Ultra 课程里不能给提交挂文件，所以这里照着 Ultra 网页自己发的请求来做，Minerva 更新后可能需要跟着改。只交文字的提交走的是同一套请求，但还没有真正发送过。
- Gradescope 作业在 Minerva 里只有截止日期，提交状态和分数请用 `gradescope_*` 工具查。
- Minerva 和 Gradescope 工具的 `courseId` 都可以写短代码（如 `COMP3620`），会自动匹配最新一年的那门课。
- Gradescope 部分依赖网站的内部实现，Gradescope 改版后可能需要跟着更新。
- Turnitin、Panopto 等第三方 LTI 工具里的内容拿不到。
- 请合理使用，遵守学校的 IT 使用政策和学术诚信规定。

## 参与贡献

请看 [CONTRIBUTING.md](CONTRIBUTING.md)。`main` 分支受保护：所有改动都要走 PR，并通过 CI（`npm test`）。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

[ISC](LICENSE)
