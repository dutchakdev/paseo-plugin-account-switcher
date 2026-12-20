Account Switcher 让你在 Paseo 中使用多个 Claude、ChatGPT/Codex 和 Cursor 订阅账号，并可添加官方 Anthropic 或 OpenAI API 密钥作为订阅用尽时的付费备用。你可以为每个智能体选择账号，切换现有对话的账号，为每个提供商设置默认账号，并查看每个订阅账号的用量限制。切换只在同一提供商内进行，且为手动操作，除非你为限制用尽的情况开启自动切换，或选择在订阅用尽时继续使用 API 密钥。

限制涵盖提供商报告的所有时间窗口，例如 5 小时和每周用量，并显示重置时间。Codex 按用量计费的工作区套餐显示每月额度（credits），Claude 企业席位显示每月消费额度。

插件界面为英文，下文中的按钮名称保留英文原文。

## 工作原理

- 在聊天的账号切换器中选择 **Check sign-in** 可重新验证登录。插件核实用户和组织一致后，可恢复正在使用的账号。对于尚未记录身份且已退出登录的旧 Claude 配置，请先核对邮箱、组织 ID 和关联聊天数量，再确认绑定。空闲时可以用同一账号重启会话。旧登录信息会保留在守护进程所在的主机上，直到移除账号。

- 你添加的每个账号都有独立的凭据配置文件。设置、技能和会话历史仍与现有 CLI 配置共享，因此配置文件并不是沙箱。
- 在 Accounts 中开启 **Account switching**，会让 Paseo 的提供商命令指向插件的启动器，启动器以智能体所选账号运行官方 CLI。关闭该开关会恢复原始命令；移除插件前请先关闭它。
- 打开 **Manage** 可检查登录、刷新限制、重命名添加的账号或将其设为默认账号。每个添加的账号都有可见的 **Remove** 按钮，确认窗口会说明阻止移除的原因。**Current CLI** 条目使用主机自身的登录，无法在这里移除。
- 新智能体会使用其提供商的默认账号。如果最近读取的数据显示：默认账号已用尽某个账号级限制且重置时间尚未到来、Codex 报告不允许常规使用、其套餐不提供为该智能体选择的 Codex 模型，或默认账号需要重新登录，智能体会改用剩余百分比最多的已登录订阅账号。单个模型的限制和额外付费用量不计入。如果所有已登录的订阅账号均已用尽且已开启 **Continue on an API key**，智能体会改用第一个就绪且提供该模型的 API 密钥。否则在所有账号都被排除时，仍使用默认账号。API 密钥不能设为默认账号。在 Accounts 中该提供商下选择 **Always use the default** 可关闭此行为，使默认账号始终生效。
- 创建智能体的工具可以指定起始账号：创建时在智能体环境中设置 `PASEO_ACCOUNT_SWITCHER_ACCOUNT` 为账号名称或 ID（包括 API 密钥），智能体就会在该账号上启动，不受限制影响。以此方式指定在 API 密钥上启动的智能体会留在该密钥上，不会自动切回。该账号无法使用，或已选择 **Always use the default** 而该账号不是默认账号时，不会创建智能体。
- 在输入框中输入 `/account 名称` 可切换当前对话的账号，`/account default` 切换到提供商的默认账号：智能体空闲时立即生效，否则在切换器中通过 **Apply** 应用。命令中心（⌘K）为每个已登录的订阅账号提供 **Make “名称” the default**（不包含 API 密钥）。
- 对话中会有一行记录已应用的切换、新智能体未使用默认账号的原因（包括回退到备用 API 密钥），以及订阅限制重置后切回订阅账号的记录。这些记录是尽力而为的，在守护进程重启后不会保留。
- 已登录的订阅账号也会显示在 Paseo 的 Usage 视图中；使用托管账号的智能体，其 Paseo 用量弹窗会显示该账号。API 密钥不会出现在限制监控或 Paseo 的 Usage 视图中。
- 当某个回合因所用账号的限制已用尽而停止时，对话中会出现一行，显示限制解除的时间，以及一个按钮（例如 **Switch to Second and continue**），用于切换到剩余最多的已登录订阅账号。切换后会请智能体继续。如果没有已登录的订阅账号有余量、至少有一个订阅账号已用尽，且开启了 **Continue on an API key**（同时未开启 **Always use the default**），该行会提供就绪的 API 密钥并标注 **(API key, paid per token)**；否则如实说明没有其他账号有余量。Codex 将这类回合报告为失败；Claude 则将其报告为已完成，因此只有当上次读取的数据已显示账号用尽、且该账号的付费额外用量没有剩余时，插件才会检查已完成的 Claude 回合。每次账号用尽，对话中只出现一行，而不是每个回合一行。在 Accounts 中该提供商下，**When a limit runs out during a chat** 可设为 **Switch automatically**，无需点击即自动切换；默认值为 **Offer a switch**。在已完成的 Claude 回合之后，自动切换不会请智能体继续，因为该回合可能确实已经完成；该行会说明下一条消息将在新账号上运行。自动切换每个回合最多一次，每个对话每小时最多三次，且不会切回该对话一小时内刚离开的账号；切换到 API 密钥不受每小时次数上限和一小时内离开列表的限制，但仍遵守每回合一次的规则。
- **API 密钥作为付费备用。** 在 Accounts 中各提供商的 **API keys** 分区下，可添加官方 Anthropic 或 OpenAI API 密钥。密钥仅支持官方端点（不支持自定义基础 URL），在月度赠送额度用尽后按 token 向银行卡计费，且插件不显示余额或已花费金额；请在 [Claude Console](https://platform.claude.com/spending/spend-limits) 或 [OpenAI Platform](https://platform.openai.com/settings/organization/limits) 设置月度消费上限（OpenAI 还需开启 **Enforce a hard limit**；执行存在轻微延迟，实际花费可能略高于上限）。在 **When every subscription is used up** 下开启 **Continue on an API key** 后，新智能体和对话仅在没有任何已登录订阅账号有余量且至少有一个订阅账号已用尽时才会转到密钥（未登录或未验证的订阅不算作已用尽）。一旦用量读数显示订阅账号恢复余量，智能体会在当前回合结束或新读数到达时自动切回，且不发送 **Continue.** 提示。由你亲自放到密钥上的智能体（通过 **Apply**、`/account` 或创建时指定）会留在密钥上，不会自动切回。该提供商需要先设置默认账号，否则此开关保持关闭。守护进程重启后，切回要等到 Paseo 下次调用插件才会进行，因此处于空闲的密钥智能体可能在切回前多用一个回合的密钥。密钥卡片提供 **Check**、**Replace key**（运行中的智能体从下次启动起使用新密钥）、**Rename** 和 **Remove** 操作。
- 输入框旁的账号标签会打开当前对话的切换器。API 密钥排在订阅账号之后并标注 **API key · paid per token**，运行在密钥上时标签会显示 **paid per token**。对话只会通过 **Apply**、`/account 名称`、限制行的切换按钮、你开启的自动切换，或从备用 API 密钥自动切回来更换账号，且仅在智能体空闲、没有待处理的权限请求时进行；Paseo 会重新加载智能体并保留会话。在重新加载之前被拒绝的切换不会改变任何内容。如果切换在重新加载开始后失败，插件会尝试恢复之前的账号。
- 新的 Cursor 对话会使用其默认账号。可在 Accounts 和对话账号切换器中查看 Cursor 用量。

## 设置

- macOS 或 Linux 守护进程上的 Paseo 0.11 或更高版本，以及 Node.js 22.12 或更高版本。
- 守护进程上需要官方 Paseo CLI，以及 Claude Code、Codex 或 Cursor CLI 至少其一。缺少 CLI 的提供商会显示为不可用；安装后重新加载插件，并在该提供商的分区中选择 **Enable**。
- 每个订阅账号都需要 Claude、ChatGPT 或 Cursor 订阅（添加账号时会在 Paseo 中运行官方 CLI 登录流程），并可选在 Accounts 中添加官方 Anthropic 或 OpenAI API 密钥作为付费备用。不支持自定义基础 URL、第三方端点以及主机环境变量中的 API 密钥覆盖。
- Cursor 账号需要 Linux 守护进程。使用 Cursor 前，先在 Paseo 中添加 ID 为 `cursor` 的自定义 ACP 提供商，重新加载插件，再在 Accounts 中启用 Cursor，并通过浏览器登录添加账号。

## 读取和发送的内容

- 插件读取每个账号已保存的登录信息：Codex 的 `auth.json`，以及 Claude 存放在 macOS 钥匙串或配置文件 `.credentials.json` 中的凭据。Codex 文件用于识别 ChatGPT 账号；Claude 访问令牌用于用量请求的认证，官方 CLI 报告当前登录的是哪个 Claude 账号。令牌只保留在守护进程上。Paseo 客户端会收到每个账号的邮箱、套餐和限制。
- API 密钥仅针对官方 `/v1/models` 端点验证（`api.anthropic.com` 或 `api.openai.com`），同时记录密钥可用的模型列表。Claude 密钥保存在 `<plugin data dir>/keys/<account id>`（位于 `0700` 目录中的 `0600` 文件），仅在启动时作为 `ANTHROPIC_API_KEY` 传给 CLI。Codex 密钥通过标准输入交给 `codex login --with-api-key` 写入该密钥配置文件的 `auth.json`，其 `config.toml` 设置为 `forced_login_method = "api"`。密钥始终保留在守护进程上（客户端仅可见最后四位），不会参与用量监控或显示在 Paseo 的 Usage 视图中，也不显示余额或消费。
- Claude 限制来自使用该账号访问令牌向 `api.anthropic.com` 发出的请求。当该令牌过期时（例如账号闲置），插件会以该账号运行 `claude -p /usage --no-session-persistence`，由官方 CLI 续期令牌，每 10 分钟最多一次。该命令不发送模型消息，也不保存会话。Codex 限制和套餐的模型列表来自官方 `codex app-server`，它会向 OpenAI 查询，并可能刷新账号令牌。限制检查不会发送任何模型消息。
- 为在 Paseo 的 Usage 视图中列出账号，插件会以来源名称 Account Switcher 上报它已收集的限制数据，不会产生新的提供商请求。对于使用托管订阅账号的智能体，插件会把该账号的配置文件目录加入智能体的会话环境，使 Paseo 的用量弹窗读取正确的账号。API 密钥不会出现在用量或 Paseo 的 Usage 视图中。
- 插件发给智能体的唯一消息是 **Continue.**，仅在通过限制行完成切换之后，或在失败回合之后自动切换完成时发送。
- 限制每 5 分钟刷新一次；Accounts 或切换器打开时每分钟刷新一次。缺失的值显示为无数据，刷新失败时可能保留上次的值并标记为过期。在主机设置中关闭 **Check usage** 时（Paseo 0.15 及更新版本），插件不发起额度请求，额度用尽时也不提供切换；Accounts 页面会说明这一点。
- 移除托管账号会删除其配置文件和已保存的登录信息或密钥文件，在 macOS 上包括 Claude 订阅账号的钥匙串项。共享的会话历史会保留。

## 限制

- **Apply** 和从 API 密钥自动切回都会通过 Paseo 重新加载智能体，而 Paseo 无法锁定同一时刻从另一个客户端发送的消息，该消息可能被中断。
- API 密钥按 token 计费，不显示额度余额或已花费金额，插件也不会控制消费上限。请在 Claude Console 或 OpenAI Platform 设置月度消费上限；OpenAI 还需开启 **Enforce a hard limit**，否则上限不会使请求失败。执行并非即时，花费可能略高于上限。API 密钥上不会触发自动故障转移：提供商的消费上限触发后，回合会直接显示提供商的错误信息。
- Cursor 支持依赖 Cursor CLI 的内部实现。CLI 更新后，在插件支持新版本之前，托管 Cursor 对话和登录可能被拒绝，或其中的工作区功能（如诊断）可能停止工作，少数情况下会使用另一个 Cursor 账号。
- 如果可能降级，请在设置 Cursor 之前备份账号数据：不支持 Cursor 的版本无法读取包含 Cursor 记录的账号注册表。
- Paseo 不会说明回合为何失败，并且会把因限制而停止的 Claude 回合报告为已完成，因此只有当插件在回合结束后重新读取的限制数据显示账号已用尽时，才会出现限制行。提供商未报告的限制不会触发该行，插件无法确认其账号的智能体也不会。该提供商的账号切换关闭时，不会给出任何切换建议。
- Paseo 的 Usage 视图可能会把同一个托管账号显示两次：在你打开使用该账号的智能体的用量详情后，Paseo 自带的 Claude 或 Codex 卡片可能会出现在 Account Switcher 卡片旁边。插件无法合并不同来源的卡片。
- 不同套餐提供的模型不同：切换到不提供该智能体模型的套餐后，下一条消息会失败。对于 Codex，切换器会将智能体的模型与该账号套餐提供的模型进行比较，并在 **Apply** 前给出提示。Claude 和 Cursor 不以这种方式报告模型，因此没有此项检查。
- Codex 的 **In browser** 登录必须在守护进程所在的电脑上完成。在其他设备上请使用 **Device code**。
- macOS 钥匙串不可访问时，Claude 账号会显示 **sign-in unavailable**。请在守护进程所在会话中解锁钥匙串，然后重新检查登录。通过 SSH 启动的守护进程可能无法共享桌面的访问权限。若官方 CLI 无法续期过期令牌，请重新登录。
- 提供商可能更改限制格式。插件无法读取的值显示为无数据。

## dutchakdev 的其他插件

- [Machine Cleaner](https://github.com/dutchakdev/paseo-plugin-machine-cleaner)：查找孤立的 Paseo 工作树、插件残留和开发缓存，并在确认后清理选中的项目。
- [Machine Status](https://paseo.sh/zh-CN/plugins/dutchakdev/machine-status)：显示守护进程所在 Mac 的负载、内存、磁盘、智能体启动的端口和进程以及 Docker，并可清理开发缓存、经确认后停止进程。
- [Mermaid](https://paseo.sh/zh-CN/plugins/dutchakdev/mermaid)：在聊天消息和 `.mmd` 文件中绘制 Mermaid 流程图和时序图，支持桌面端和移动端。
- [secure-input](https://paseo.sh/zh-CN/plugins/dutchakdev/secure-input)：智能体通过表单向你索取密钥；每个值写入一个短期文件，智能体只移动该文件而不读取其内容。
