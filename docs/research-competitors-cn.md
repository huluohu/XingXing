# 狌狌 Xingxing 国内竞品与中文用户需求调研

> 调研时间：2026-12-30。范围：思源笔记、语雀、wolai、FlowUs、为知笔记、腾讯文档（含 ima）、Cubox、flomo、幕布、Notion 中文用户话题，以及中文特有需求专题。
> 口径说明：价格以 2025–2026 官网/官方页核对为准，第三方转引已标注；wolai 官网定价未能公开核实，数字仅作锚点；为知个人价以 App Store 内购+用户自述交叉核对；小红书内容未被公开搜索有效索引，未写成已证实结论。

## 结论先行

1. **国内市场没有一款产品同时做到「本地独立完整 + 块编辑/数据库/双链 + 真正的自托管同步服务器（客户端直连）+ 团队协作/分享」**。思源占了本地与块双链，主动放弃协作、公开分享和自托管同步；为知有过完整自托管形态（客户端直连自建服务器）但已半停滞；语雀/wolai/FlowUs/腾讯文档全是云端，导出设卡或有损是共同伤口。狌狌的既定形态（客户端独立完整、服务端同样完整、同一工作区绑/解绑）正好落在空位上。
2. **信任是这个赛道的核心货币，且已被反复透支**：语雀 2023 年宕机 7 小时+免费版缩水、wolai 2023 年被钉钉收购后更新近乎停滞、为知被 ONES 收购后产品线分裂与格式强制升级、FlowUs 免费空间闲置回收条款。用户迁出理由高度一致：数据锁死、导出不完整、怕停服。本地优先+无损导出+自托管不是极客偏好，是主流迁出人群的刚需叙事。
3. **个人付费天花板已被锚定**：语雀专业 99 元/年、超级 299 元/年；FlowUs 专业 159 元/席位/年；Cubox Pro 98 元/年、Pro+AI 198 元/年；flomo PRO 99 元/年；幕布 90 元/年；思源同步自备存储 80 元买断、思源云 148 元/年。个人年费 90–198 元是验证区间；免费版必须「正常可用」，把公开分享/篇数/批量导出收进会员是语雀、wolai、FlowUs 都踩过的信任雷。
4. **微信剪藏与中文搜索是入场券级刚需**：公众号文章转发入库（Cubox 微信助手、FlowUs 剪藏、为知服务号、ima 长按打开）已被验证愿付费；Notion/Obsidian 的中文子串搜索是结构性痛点，国产工具分词方案各有副作用，谁把「分词召回+双字词+拼音+相关度」做对谁有可感知优势。
5. **AI 是入场券不是差异化**：语雀、腾讯、wolai、FlowUs 全部接入 DeepSeek/混元做问答双写；被骂的是强塞、关不掉、点数月清零、MCP 锁最高档。BYOK（自带 Key）+可关+不锁 API 是更优姿势（思源、FlowUs 团队版已验证）。

---

## 一、思源笔记 SiYuan（本地优先派标杆）

### 定位与用户
云南链滴科技（B3log）2020 年开源（AGPL-3.0），「隐私优先、本地优先的个人知识管理系统」，细粒度块级引用+Markdown 所见即所得。GitHub 约 4.78 万 star（2026-12-20），v3.9.0（2026-12-10），更新极快。用户为从 Notion/Obsidian 迁出的重度个人用户、学生、程序员、写作者；少数派 2025 长文称其中文排版细节（中英空格、表格快捷键）优于 Notion/Obsidian。明确不是团队产品：官方明言同步不支持逐字实时协作，无团队空间。
来源：https://sspai.com/post/95363 ；https://github.com/siyuan-note/siyuan/releases ；https://b3log.org/siyuan/pricing.html

### 核心功能
- 块编辑/双链：段落、标题、列表项、表格单元格皆可寻址，块引用/嵌入/同步块、反链+提及、关系图谱、虚拟引用；口碑最强，「内核级块引用，拆分移动后引用不断裂」。来源：https://sspai.com/post/95363 ；https://juejin.cn/post/7699818345805447211
- 数据库：Attribute View，表格/看板/画廊（v3.9.1 起加图表），关联、汇总、模板字段；能做书单/任务/CRM 轻量管理，公式、自动化、权限不及 Notion 数据库。来源：https://b3log.org/siyuan/features/database.html
- 搜索：块级颗粒度命中+上下文预览、保存查询、SQL 查询块；中文子串检索可用口碑好，但分词实现官方未公开。来源：https://notionchina.co/articles/1794989590000
- AI：BYO Key（OpenAI 兼容/Ollama 本地模型）；v3.9.0 新增内置 DeepSeek（按 token 计费、免填 Key）。来源：https://b3log.org/siyuan/features/ai.html
- 分享发布：无一键公开页；局域网只读发布服务（6808 端口、五级访问控制）；公网分享靠社区插件。来源：https://siyuannote.com/article/1725202951
- 剪藏：官方浏览器扩展剪到本地；微信收集靠思源云订阅的「云端收集箱」，自备存储没有。来源：https://b3log.org/siyuan/pricing.html
- 其他：PDF 标注双链（Obsidian 迁移者主要动因）、FSRS 闪卡、OCR、Go 模板、日记、历史快照。插件集市五类（插件/主题/图标/模板/挂件）+API/MCP/CLI，规模明显小于 Obsidian。

### 本地/同步/自托管/导出
- 本地工作空间文件夹，文档为 `.sy`（JSON）、附件在 `data/assets`；不注册不联网功能完整。来源：https://b3log.org/siyuan/features/local-first.html
- 同步付费、端到端加密：自备 S3/WebDAV（不支持坚果云）或思源云 8GB；官方禁止同步盘直接同步工作空间（会损坏）；快照文件级合并非实时，两端同时编辑产生冲突文档，「交替使用」是使用纪律。来源：https://b3log.org/siyuan/features/sync.html
- Docker 自托管三大官方限制：桌面/移动 App 不能连接（只是浏览器客户端，不是同步服务器）、不支持导出 PDF/HTML/Word、不支持导入 Markdown。来源：https://b3log.org/siyuan/features/self-hosting.html ；https://www.kshare.top/posts/siyuan-docker-self-hosted-notes-2026/
- 导出：带附件 Markdown zip/PDF/Word/HTML 免费不设卡，但语义有损——块引用只能降为脚注或锚文本、回导动态引用不恢复；迁 Obsidian 表格压平、`siyuan://` 链接失效、子文档层级丢失。够带走文字附件，不够无损迁移。来源：https://www.zhetengya.com/tools/siyuan-notes ；https://www.cnblogs.com/bleemyoung/articles/20315794

### 定价（官网现行）
本地 ¥0 终身功能不阉割；自备存储同步 ¥80 一次买断终身；思源云 ¥148/年（8GB+近实时同步感知+图床+云端收集箱+微信提醒），续订价终身锁定、不退款。来源：https://b3log.org/siyuan/pricing.html

### 短板与抱怨
协作与分享弱（团队出局）；同步心智负担（不能同时改、冲突文档、忘密钥云端作废、免费版无官方同步）；`.sy` 格式锁定感「提桶跑路不方便」；Docker 版预期落差（以为是同步服务器）；概念密度高偏程序员，移动端以查看速记为主。停服风险低是其口碑根基。来源：https://iggysoft.com/siyuan-notion-alternative/ ；https://zhuanlan.zhihu.com/p/450541559 ；https://zhuanlan.zhihu.com/p/342367843

---

## 二、为知笔记 WizNote（自托管先行者，现半停滞）

### 定位与用户
2011 年老牌国产云笔记，个人用户曾逾 500 万；**2022 年 1 月被 ONES 全资收购**，编辑器能力并入 ONES Wiki，个人版 WizNote X 独立团队运营。现定位个人知识管理+小团队轻量知识库，强项是收集—组织—检索—共享经典链路，不追块/双链/数据库新范式。经典版/重构版/Lite 多客户端并存，认知成本高。来源：https://developer.aliyun.com/article/1025750 ；https://segmentfault.com/a/1190000041300385 ；https://fenq.com/choice-of-note-taking-software/

### 核心功能
- 编辑：经典版富文本+Markdown+大纲；重构版宣称块编辑与双链，实测「并非双链笔记意义上的双向链接」。来源：https://juejin.cn/post/7113537214931271693
- 数据库/多维表：没有，靠多级目录+标签树。来源：https://blog.csdn.net/weixin_33428613/article/details/166406037
- 全文搜索：传统强项，正文+附件内容、标签筛选，中文检索口碑好。
- AI：未查到官方 AI 功能可靠出处，智能化明显落后（网上「AI 助手/v10」多为 SEO 内容，不采信）。
- 分享：链接/二维码、群组空间、文档级角色权限、评论；协同异步，无实时光标。
- 剪藏（最强项）：网页剪辑（整页/正文/片段）、微信公众号服务号一键收藏、邮件转发收藏、微博收藏。来源：https://yuanxi.hk/seo-review/tools/collaboration/wiznote

### 本地/同步/自托管/导出
- 官方云同步为核心，桌面本地副本可离线；免费试用 100 天后不升级 VIP 新建/修改无法上传。
- 私有部署 wizserver：官方 Docker 镜像（含完整服务端+网页版，x86/ARM64/ARMv7），**5 用户内永久免费、官方桌面/手机客户端可直连自建服务器**——与思源 Docker 的最大区别；超 5 用户 199 元/用户/年，买 3 年升永久授权。来源：https://cloud.tencent.com/developer/article/1851561 ；https://yuanxi.hk/seo-review/tools/collaboration/wiznote
- **但镜像多年未更新**：Docker Hub 全部镜像最后推送约 2022 年底，维护停滞，安全兼容风险自担。来源：https://hub.docker.com/u/wiznote
- 导出：单篇 HTML/Word/PDF/MHT；**批量导出 Markdown 无原生入口**是长期痛点，用户靠第三方插件或逐篇导出，老用户迁 Obsidian 花约一周。来源：https://blog.csdn.net/weixin_33068055/article/details/168161020 ；https://www.zhihu.com/question/532034115/answer/2025226031607427856

### 定价
个人 VIP ¥60/年、¥8/月（App Store 内购+2026 用户自述交叉）；私有部署 5 人内免费、199 元/用户/年、3 年升永久。云端团队版无明确公开价目。来源：https://apps.apple.com/cn/app/%E4%B8%BA%E7%9F%A5%E7%AC%94%E8%AE%B0/id599493807

### 短板与抱怨（老用户流失主线）
知乎「为知笔记是怎么了」浏览量 26.9 万；7 年付费用户：「被收购后体验变差，老版本没更新，新版本不好用……手机端加载不流畅」，迁 Obsidian。重构版格式强制升级灾难（升级后手机端不能改、老版打不开、Markdown 源码不可见，复原一篇 2 小时）。iOS 版停在 2024-05 的 8.3.9，两年无新版；界面十年前的审美；云端无端到端加密，不续费后旧笔记「连看和下载都费劲」。仍被留恋：剪藏+微信收藏、全文检索、Linux 原生客户端、私有部署 5 人免费、便宜。来源：https://www.zhihu.com/question/532034115/answer/2025226031607427856 ；https://xiaoweibox.top/blog/obsidian-84-local-first-three-layer-sync-backup

---

## 三、语雀 Yuque（蚂蚁集团，大厂知识库）

### 定位与用户
「文档协同+知识管理」，空间—团队—知识库—目录树，像一本本书组织文档。心智最强的是互联网产研/技术团队结构化沉淀+个人创作者数字花园。2022 年个人版收费后从内容社区转工具，创作者心智冲突。来源：https://xcz.yuque.com/about/price ；https://www.zhihu.com/question/562238887/answer/2028654474722391771

### 核心功能
- 文稿四类：文档/画板/工作表/数据表同编辑器；Markdown/富文本、代码高亮、LaTeX、Mermaid；数据表有表格/看板/画册视图，是弱化版多维表，深度不及飞书/Notion。来源：https://www.aipuzi.cn/ai-tools/yuque.html
- 块编辑：卡片式编辑器，中文排版/目录/大纲口碑极佳，但不是「万物皆块+数据库关联」。来源：https://blog.csdn.net/weixin_27791839/article/details/164490504
- 双向链接：弱，无原生双链/块引用/图谱，对比表标「不支持」。来源：同上
- AI：助手（续写/总结/翻译）、跨库语义问答带引用、接入 DeepSeek；**MCP/API 锁超级会员 299 元档**。来源：https://post.smzdm.com/p/a6zdpxgn/
- 分享发布：外链可设权限/密码/有效期，但**互联网公开已收进专业会员**，免费版不能公开分享。来源：https://xcz.yuque.com/about/price
- 剪藏：浏览器插件网页剪藏+「小记」碎片收集；微信剪藏非强项。
- 协作：多人实时编辑、段落评论、版本回溯；空间支持钉钉/企业微信通讯录、API/Webhook（旗舰版）。

### 本地/同步/自托管/导出（重点）
- **纯 SaaS，官方明确不支持私有化部署**，强数据主权场景直接出局。来源：https://yuquepre.yuque.com/yuque/organizations/yp556odxdydgheng
- 离线弱：只有缓存副本，核心编辑依赖联网。来源：https://juejin.cn/post/7721267154369052712
- 导出设卡（官方现行）：单篇 Word/Markdown/PDF/JPG，数据表仅 Excel；**整库导出只有 lakebook（自有格式）+PDF，单次上限 200 篇**，无官方整库 Markdown zip；Markdown 导出图片是 CDN 外链易失效；收藏无导出入口；协作库管理员可禁成员导出。催生一堆第三方批量导出工具。来源：https://www.yuque.com/yuque/thyzgp/import-lake-to-lark ；https://www.cnblogs.com/navyum/articles/19977870 ；https://github.com/ouyangfeng2022/yuque-exporter

### 定价（现行）
个人：免费（新建 100 篇/月、100 知识库、AI 100 次/天、协作 5 人、流量 1GB/月、单图 10MB、附件 30MB、无视频、不能互联网公开）；专业会员 99 元/人/年（无限文稿、1500 库、AI 无限、协作 50 人、开放公开）；超级会员 299 元/人/年（协作 500 人、MCP 门槛）。团队空间：标准免费、专业 99 元/人/年、旗舰 199 元/人/年（水印/IP 白名单/日志/API），教育/公益/初创认证免费旗舰。来源：https://xcz.yuque.com/about/price ；https://yuquepre.yuque.com/yuque/organizations/yp556odxdydgheng

### 短板与抱怨
- **2023-10-23 宕机**：运维 bug 误下线华东存储节点，故障 7 个多小时，官方致歉+个人补偿 6 个月会员。来源：https://www.yuque.com/sysudj/uems/irz9b967cx2tqd69
- 迁出文原话：「信任这种东西一旦崩塌就很难重新建立」，担心玉伯离开、钉钉文档竞争下「突然凉了」。来源：https://juejin.cn/post/7298314768251519011
- 免费版持续缩水：公开分享收进会员、100 篇/月卡重度用户、续费 4 年老用户吐槽 PDF 附件无法浏览。来源：https://post.smzdm.com/p/a6zdpxgn/
- 数据锁死感：「导不出来的笔记，等于租的」。迁出目的地：Obsidian（数据主权）、思源（块+双链+本地）、Notion（怕再迁的人排除）；团队迁飞书/Confluence。

---

## 四、腾讯文档 + ima（分发巨头，知识库在 ima）

### 定位与用户
腾讯文档是**可协作云端 Office+AI 工作台**，不是知识库：文档/表格/幻灯片/PDF/收集表+智能文档/智能表格/智能白板/导图/流程图十大品类，靠微信/QQ 分发，全民办公与中小团队轻协作。**腾讯真正的知识库是 ima**（2024-11 上线，2025 全面开放，混元+DeepSeek 双模型，2025-10 发布 2.0 Agent 任务模式），才是个人知识库赛道正面对手。来源：https://apps.apple.com/cn/app/%E8%85%AF%E8%AE%AF%E6%96%87%E6%A1%A3/id1370780836 ；https://www.aigc.cn/ima-knowledge-base

### 核心功能
- 智能文档：多页面树状目录、30+ 组件、可嵌表格/图表/导图/视频、拖拽分栏——最接近知识库页面树，但本质是单篇协作文档集合，无目录治理/双链/图谱。来源：https://bpyshop.com/297.html
- 智能表格（多维表）：关系型结构化引擎、丰富字段、六大视图（表格/看板/画册/表单/甘特/仪表盘）、自动化、字段级权限——国内免费档里深度最够的一块。来源：https://main.qcloudimg.com/raw/document/product/pdf/1663_103164_cn.pdf
- 块/双链/搜索：组件块拼装非数据库块；无双链；全文搜索口碑差（差评「文档搜索功能是废的」）。来源：https://apps.apple.com/cn/app/%E8%85%AF%E8%AE%AF%E6%96%87%E6%A1%A3/id1370780836
- AI：AI 工作台/「人机双写」（AI 以同事身份同屏改稿可回溯），混元+DeepSeek-R1，与元宝互通，积分制收费。
- 分享发布全场最强：微信/QQ 链接/小程序卡片点开即看即编、免注册免装 App，收集表发群回收是国民级场景。来源：https://yuanxi.hk/seo-review/tools/collaboration/tencent-docs
- 剪藏：腾讯文档本体弱；**ima 极强**——公众号文章/微信文件/收藏长按「用 ima 打开」一键入库，微信生态独家优势。来源：https://www.aigc.cn/ima-knowledge-base

### 本地/同步/自托管/导出
- 个人/团队纯云端，**离线断网只能看不能改**。来源：https://yuanxi.hk/seo-review/tools/collaboration/tencent-docs
- 企业版有私有化（与语雀最大区别）：本地部署、500 人起购、100+ API。来源：https://cloud.tencent.com/product/tdb
- 导出：传统文档与智能文档官方只能导出 **Word/PDF，不能直出 Markdown**（支持的只是输入快捷语法），只有原生 Markdown 文档能导 .md；批量导出/水印/大附件是会员权益；迁 Obsidian/Notion 需第三方工具或 docx+Pandoc 绕行。来源：https://socialexport.app/convert/tencent-docs-to-markdown

### 定价（2026-12-20 官网核对）
个人：基础免费（存储仅 1GB、回收站 7 天）；会员 9 元/月；超级会员 158 元/年（380GB、AI 500 积分/月）；超级会员 Plus 298 元/年（500GB、AI 1200 积分/月）。企业版：基础免费（10 人、10GB）、专业 250 元/用户/年、商业 399 元/用户/年、私有化联系销售。来源：https://www.runmie.com/56084.html ；https://cloud.tencent.com/product/tdb

### 短板与抱怨
体验口碑长期垫底（臃肿、模板少、公式卡、宕机、导出图片不显示/表格格式乱，媒体总结「口碑崩坏，难打钉钉飞书」）；会员墙处处小墙（1GB、7 天回收站、PDF 转换/批量导出都要会员）+AI 强塞关不掉；知识库深度不足（单篇文档为协作单位，无目录治理/双链/块引用，表格万行卡顿）；微信绑定双刃（脱离微信即失效，Markdown 导出缺失进不了 Obsidian/Notion 工作流）。来源：https://www.ichaoqi.com/zhuanlan/2024/0125/66619.html ；https://yuanxi.hk/seo-review/tools/collaboration/tencent-docs

---

## 五、wolai（我来，被钉钉收购的国产 Notion）

### 定位与用户
2020 年 6 月上线，云端协作平台+个人笔记，页面层级+块编辑+双向链接。用户是想要 Notion 灵活性、又要中文排版/国内服务器/微信剪藏/国内嵌入的知识工作者、学生、创作者、中小团队。**2023 年 3 月被钉钉全资收购**（不是传闻），团队并入钉钉做智能化文档；钉钉个人版大量复刻 wolai 但账号数据未打通，引发「独立 wolai 是否被放弃」疑问。来源：https://pandaily.com/dingtalk-acquires-collaborative-work-tool-maker-wolai ；https://www.jiemian.com/article/10008337.html

### 核心功能
40+ 内容类型块、中文 `/` 菜单与拼音快捷指令（早期口碑点）；多维表格多视图+记录独立成页+表单/按钮块/自动化；块级双向链接+同步引用+2D/3D 图谱（粒度细于早期 Notion）；站内搜索+图片 OCR 检索（曾付费）；AI 写作/问答，2025-02 接入 DeepSeek-R1；免费发布网页近似博客（免费版不能关底部广告与声明）；微信助手剪藏（文字/图片/音频/文件/聊天记录/公众号）；模板市场；多人实时协作、权限细到页面/行/列；2026 年已有官方 MCP 但文档维护不足。来源：https://hello123.com/link/3785 ；https://www.zhihu.com/question/397178548/answer/2451215117 ；https://elmagnifico.tech/2026/06/16/Wolai-MCP/

### 本地/同步/自托管/导出
- **云端为唯一事实源**，创始人早期明言只支持暂时离线编辑、「不会变成一个本地编辑器软件」，本地无用户可管理的源文件。来源：https://www.ddooo.com/softdown/212962.htm ；https://www.cnblogs.com/caixiaoqi/p/16999824.html
- 离线「飞行模式」仅付费版，离线时图谱/嵌入/书签受限。来源：https://hello123.com/link/3785
- 导出：单页 Markdown/HTML/Word/PDF/CSV；整空间批量 Markdown 曾为会员能力，免费逐页导；高级块降纯文本、块链接丢失、数据库字段变普通文本，导出有损。来源：https://www.z865.com/article/685214.html ；https://blog.csdn.net/weixin_28520495/article/details/165318228
- 私有化：未找到标准自托管版本，企业能力是钉钉/企业微信对接与水印/权限控制，数据不落客户服务器。

### 定价（可信度警告）
官网完整价格未能公开核实，第三方数字冲突（99/128/158 元/年、约 19 元/月）。可交叉锚点：个人专业版长期原价 158 元/年、教育优惠 98 元/年；免费版单文件约 3MB、无飞行模式、空间有限、AI 有额度，专业版单文件约 1GB。来源：https://github.com/ivmm/Student-resources ；https://hello123.com/link/3785

### 短板与抱怨
收购后更新放缓：用户翻日志称最近一条停在 2025-10、2024-05 后一年多零星发版，反馈像「放进漂流瓶」；数据审查争议（条款保留图片/视频/音频机器检测+人工二次确认删除权）；加载慢、iPad 键盘遮挡等移动端问题；高级块/批量导出/飞行模式/微信剪藏都曾绑会员，涨价后有人导出三年笔记迁走。短期停服概率低（背靠阿里），**被吸收、独立品牌降级、被迫迁钉钉的风险更高**。来源：https://yudesk.dev/blog/claude-code-obsidian-second-brain ；https://cloud.tencent.cn/developer/ask/2200499 ；https://www.jiemian.com/article/10008337.html

---

## 六、FlowUs 息流（仍独立活跃的国产 Notion）

### 定位与用户
2021 年创立（云上绿洲，杭州），「新一代知识管理与协作平台」，云端空间承载文档/多维表/知识库/文件夹网盘/流程图/团队协作。创始人汪兆飞（锤子研发总监、阿里云协作、百度网盘文档业务出身），IDG 等数千万元融资。用户为个人创作者、学生、研究者、中小团队；官网称百万用户（厂商口径）。创始人称已盈亏平衡，同时另创面向全球的 Kollab——产品仍活，但注意力分流是长期观察项。来源：https://www.flowus.com/share/5e958904-5cae-44b3-9030-5a13efcc671f ；https://www.tahou.com/article/202903874154771461

### 核心功能
块编辑（基础块+页面/多维表/模板按钮/块引用/同步块高级块）；多维表格（表格/看板/画廊/日历/时间轴/目录/收集表，公式/关联/汇总/跨页引用）；双向链接+同步块；全文搜索免费含（但 V2EX 称全局搜索很慢）；AI 写作/文件解读/空间问答/AI 多维表，按点数计费、团队版 BYOK；分享/评论/演示/付费订阅/公开主页（公开分享链接、密码、自定义域名、关广告均为付费权益）；免费含微信剪藏+Web Clipper；模板市场上百模板；实时协作（免费 5 外部协作者、专业 100、团队 250）；文件夹页面整包上传预览办公文件（特色）；2026 年开放 API/MCP/CLI 且更新密集。来源：https://sspai.com/post/73465 ；https://www.flowus.cn/pricing ；https://www.flowus.com/b30dd458-7fb9-4e29-b5ed-e09274465c34

### 本地/同步/自托管/导出
- 云端优先多端实时同步，无「本地文件夹即知识库」模式。离线口径不一：PC 可离线编辑（需事先同步，模板库/历史不可用），移动端卡顿跳动、离线完整性弱。来源：https://sspai.com/post/73465 ；https://apps.apple.com/cn/app/1596545050?see-all=reviews&platform=ipad
- 导入强于导出：CSV/Markdown/HTML/Word/Notion 压缩包导入；导出 Markdown 等，但多维表关联/公式/文件夹页面/双链/图片防盗链迁出易断裂。来源：https://notionchina.co/articles/1794982336078
- 私有化说法矛盾：第三方有称企业版支持、也有称以 SaaS 为主，官网定价页无企业私有化档位——**不能视为已公开证实的标准产品**。来源：https://www.flowus.cn/pricing
- 闲置回收风险：2026 年协议修订，免费空间连续 12 个月无活跃可被休眠/回收（付费豁免）。来源：https://www.allflow.space/51171168-3fcb-4b14-b359-53a58380da4c

### 定价（官网现行，2026-12-30 核对）
免费：5000 区块、200MB、单文件 2MB、5 外部协作者、无页面历史、AI 1000 点一次性、公开分享不在免费权益。专业版 159 元/席位/年（无限区块、200GB、单文件 5GB、30 天历史、AI 1500 点/月）。团队版 269 元/席位/年（300GB、180 天历史、AI 3000 点/月、BYOK、水印）。AI 加购 30 元/月 1 万点、100 元/月 3.5 万点，点数当月清零不结转。来源：https://www.flowus.cn/pricing

### 短板与抱怨
性能是主诉：V2EX 两年用户称全局搜索慢、Markdown 表格超约 20 页卡、遇过表格被删 Bug，留下主因是迁移成本高；移动/平板卡顿、长页拉不动、折叠列表编辑跳动、怕内容丢失；单页字数多输入卡顿；免费版收紧感（5000 区块/200MB/2MB/无历史/公开分享付费）更像试用层，AI 点数月清零制造持续付费压力。运营活跃无停服迹象，风险在创始人分心 Kollab。来源：https://www.v2ex.com/t/1130860 ；https://zhuanlan.zhihu.com/p/1092205871

---

## 七、轻量/垂直工具：Cubox、flomo、幕布

### Cubox（稍后读/剪藏）
Odd Lab「AI 稍后阅读助手」，收藏→沉浸阅读→高亮标注→回顾，无社交推荐、数据私密，公开称全球用户超 70 万。入口全：浏览器扩展、系统分享、**微信助手转发收公众号**、收藏邮箱、开放 API/CLI；对知乎/小红书/公众号正文解析优化、去广告、**网页快照防 404**；多色高亮+标注漫游、嵌套收藏夹+标签、全文/语义搜索；2025 后主推 AI 摘要/幻影高亮/全库问答（RAG 带出处）；自动同步 Obsidian/Notion，单篇导出 Markdown/HTML/PDF/TXT/快照。定价：免费 200 篇/每篇 3 标注；Pro 98 元/年（无限、微信助手、快照）；Pro+AI 198 元/年；到期数据保留可导出。口碑：中文平台剪藏排版干净、导出完善被少数派称「没见过把导出做得如此完善的在线剪藏软件」；吐槽免费 200 篇触顶、198 元轻度用户不值、不支持 Markdown 编辑、向知识库同步不足、小红书解析波动。
**证明的需求**：微信/中文平台剪藏是刚需入口且愿为「正文存档+防失效」付费；收藏≠知识管理，标注回顾与导出到主知识库必须顺畅；导出自由是信任货币。
来源：https://sspai.com/post/75073 ；https://nav.aoxox.com/tool/cubox-ai-read-it-later-guide.html ；https://www.meetab.cn/blog/fragmented-content-collection-tools-compare-guide.html

### flomo 浮墨笔记（卡片笔记）
「像发微博/聊天一样记笔记」，刻意不做文档编辑/双链/待办/导图/网页收藏，甚至在帮助里推荐幕布/Notion/Cubox 替代。2020 年上线，零融资、订阅制、不卖永久会员，称上百万用户。核心：**微信服务号输入**（对话发文字/图片即成卡片，不支持转发文章）、时间流卡片+层级标签、每日回顾/随机漫步、相关笔记、AI 洞察、API/Webhook（PRO 起日限写 100 条）、MCP（MAX）。定价：免费 500MB；PRO 99 元/年（15 元/月）；MAX 299 元/年（39 元/月）；App Store 4.9 分、5.4 万评分。留：极简无压、微信置顶替代文件传输助手、热力图+回顾养成习惯。走：长文差、无标题上千卡后整理难、「链接+批注」不如双链顺手、标签后期难管、**导出只有 HTML**（无 Markdown/CSV/JSON）迁 Obsidian 需脚本。
**证明的需求**：快速记录摩擦必须低到「微信发一句话」级；回顾机制是留存关键；只给 HTML 导出会被视为数据锁定，哪怕产品克制可信。
来源：https://stack.liuhuo.org/zh-hans/discover/flomo ；https://apps.apple.com/cn/app/flomo%E6%B5%AE%E5%A2%A8%E7%AC%94%E8%AE%B0-ai%E8%AF%AD%E9%9F%B3%E5%A4%87%E5%BF%98-%E5%8D%A1%E7%89%BF%E4%BE%BF%E7%AD%BE-%E6%97%A5%E8%AE%B0%E5%9B%9E%E9%A1%BE%E4%B8%8E%E6%B4%9E%E5%AF%9F/id1552314395 ；https://paper.weiblog.win/articles/f481puepktp5zace ；https://sspai.com/prime/story/member-talks-14

### 幕布（大纲笔记）
极简大纲+思维导图双视图，近年加 AI 与今日速记；只管结构不做表格/看板/数据库。Tab 缩进键盘流极顺、拖拽整段、重点标记、LaTeX、待办完成度；导出 Word/PDF/PPT/图片/HTML/**OPML**；分享链接只读/可编辑、实时光标。定价：免费可用（导出/文档数受限）；高级版 90 元/年（9 元/月、199 元/3 年），iOS 108 元/年，超级会员 299 元/年——同类最便宜付费档之一。留：方案提纲/会议纪要/备课快、免费够用、分享便捷。走：只有大纲导图、协作无权限分级/评论线程/版本对比、模板少，另有同步/丢文档个案报告。
**证明的需求**：结构化提纲↔导图有稳定付费意愿且价格锚点低（年费两位数）；单点极顺能长期留人，规模/协作需求一来就溢出；OPML 等通用导出降低迁移焦虑。
来源：https://yuanxi.hk/seo-review/tools/collaboration/mubu ；https://apps.apple.com/ca/app/%E5%B9%95%E5%B8%83-ai%E5%A4%A7%E7%BA%B2%E7%AC%94%E8%AE%B0-%E6%80%9D%E7%BB%B4%E5%AF%BC%E5%9B%BE/id1214302139

**三者共同结论**：中文用户愿为「低摩擦入口（微信/分享/速记）+ 一个极顺的核心动作 + 导出自由」付费，年费心理价位约 90–198 元；离开多因数据流不出去、规模上来整理/协作撑不住、免费额度触顶后的性价比质疑。

---

## 八、Notion 中文用户话题

### 国内可用性
不是完全不能用，而是速度与稳定性不可预期（地区/运营商/时段差异大）；个人挂代理能凑合，**团队分享最痛**（同事链接打不开/加载慢）。简体中文界面已原生支持，但汉化≠中文搜索/排版/生态本地化。中文搜索结构性短板：CJK 连续字元/子串匹配、无自定义词库与同义词、数据库属性不进全局索引、标题权重远高于正文，「明明记过却搜不到」。中文快速输入有延迟感、长文档更明显；不支持中文顿号呼出快捷键、中西文自动排版、四级标题是老抱怨。来源：https://www.v2ex.com/t/1130860 ；https://notionchina.co/articles/1795083174532 ；https://www.tixiaolu.com/posts/ai-note-tools-comparison-2026

### 付款困难
Web 端 Stripe 收 Visa/Mastercard/Amex、Apple Pay、Google Pay；不支持支付宝/微信/PayPal/单标银联自助订阅。国内双币卡常因境外无卡交易/3DS/账单地址校验/风控被拒，虚拟卡续费失败导致工作区受限。iOS 内购可用支付宝/微信 Apple ID，但主要限单人 Plus，撑不起团队席位、发票受限。价格锚点：Plus 年付 $10/人/月、Business $20/人/月，完整 AI 已并入 Business。来源：https://notionchina.co/articles/1795090396253 ；https://pinkcard.cc/en/merchants/notion/

### 迁入/迁出与迁移痛点
迁出主因：国内访问慢、分享不稳定、中文搜索不准、AI 与订阅付款门槛、数据在海外云。迁回主因：API/Webhook/MCP/国际 SaaS 连接器与自动化上限更高，国产产品生态与 Headless 管线弱。通用迁移格式：Notion 整空间导出 Markdown/HTML+CSV，FlowUs 可导入 Notion 压缩包；但「能导入」≠无损——文件夹嵌套打平、双链变纯文本、Relation/公式/Select 断裂、视图重建、图片 CDN 防盗链 403、CSV 中文乱码、嵌入失效。用户真实决策：很多人留下不是因为更好，而是迁移成本太高——**一键无损导入+可验证迁移报告本身就是强获客功能**。来源：https://www.tixiaolu.com/posts/notion-alternative-2026 ；https://notionchina.co/articles/1794982336078

### Notion 2025–2026 新功能对中文用户的影响
- 离线模式（2025-08-19）：桌面/移动可下载页面离线看/编/新建，免费手动标记、Plus 以上自动下载最近与收藏；Web 不支持、子页面单独标记、嵌入/表单/按钮受限。缓解高铁地铁与网络抖动，但仍非本地优先。来源：https://www.notion.com/releases/2025-08-19 ；https://techcrunch.com/2025/08/20/finally-notion-now-works-without-an-internet-connection/
- AI Agents（2025-09-18，Notion 3.0）：个人 Agent 跨页多步任务、Custom Agents 按计划/触发器自主运行、连 Mail/Slack/GitHub/MCP。能力上限拉高，但完整 AI 绑 Business 美元订阅，付款与数据出境问题同步放大。来源：https://www.notion.com/releases/2025-09-18
- AI 会议纪要与企业搜索（2025-11，3.1）：转写、摘要溯源、跨应用搜索、Agent 分析评论/日历/Slack/CSV。来源：https://www.notion.com/releases/2025-11-17
- Notion Mail 2025-04 推出、二手资料称 2026-09-22 关停，边缘产品生命周期风险真实存在；Gmail 生态对大陆主流邮箱/企业微信帮助不大。来源：https://www.software-lifecycle.com/sites/notion
- Notion Calendar 与 Google Calendar 双向同步，更适配 Google 生态而非飞书/钉钉/企业微信日程。

---

## 九、中文用户特有需求专题

### 1. 中文全文搜索分词
- Notion Quick Find 中文子串匹配、标题权重远高于正文、数据库属性不进全局索引；民间解法是标题加中英空格/分类前缀、页底埋同义词区。来源：https://notionchina.co/zh-tw/articles/1795083174532 ；https://notionchina.co/articles/1794373951870
- Obsidian 原生子串匹配（搜「笔记管理」找不到「笔记的管理」），社区出现 Zh Search（ICU Intl.Segmenter 分词+BM25+标题加权+拼音/模糊音+自定义词典，180 篇/67 万字索引 575ms、查询 <5ms）与 cm-chs-patch（双击选词/Vim 按词移动）。来源：https://community.obsidian.md/plugins/zh-search ；https://github.com/aidenlx/cm-chs-patch
- 思源分词式全文搜索副作用：空格被当「或」（英文词组 more than 搜出一堆 other/than）、加引号高亮异常、无结果总数、太短中文关键词易搜不到；用户诉求「自然搜索优先，高级语法后置」。来源：https://b3logfile.com/pdf/article/1654605126634.pdf ；https://blog.csdn.net/weixin_29056701/article/details/165050553
- 技术底座现实：SQLite FTS5 默认 unicode61 把整串汉字当一个词，中文几乎搜不到；解法是 trigram 三字滑窗（<3 字不命中，而中文双字词极多，需 LIKE 兜底）或入库前 jieba 预分词+空格连接（需维护领域词典，查询端同套分词）。来源：https://www.ttsogo.com/article/1204 ；https://blog.csdn.net/weixin_29611239/article/details/170624131
- **启示**：同时解决分词召回（非连续词）、双字词、相关度排序、标题加权、拼音首字母、同义词/别名、自定义词典；只做子串匹配会被判定「搜不到」。狌狌本地 SQLite FTS5 必须预先设计中文分词层（预分词或 trigram+兜底），不能裸用 unicode61。

### 2. 微信/网页剪藏
微信收藏不利于归纳、备份成问题，公众号/聊天记录/文件需转存到可搜索、可标注、可导出的知识库，少数派把微信剪藏列为信息管理核心环节。现有方案：Cubox 微信助手（转发文本/图片/音频/视频/文章，音视频转文字、图片 OCR，会员功能）；FlowUs 剪藏助手（转发即存，自动进多维表格补标题/作者/标签/链接/时间）；思源小助手（体验一般、文章剪不了图片）；为知服务号一键收藏+网页剪辑；印象笔记因微信接口规则变化不能直接发文章、体验大打折扣；腾讯文档/WPS 偏文件收集协作而非公众号正文剪藏；ima 长按打开一键入库（微信生态独家）。微信内分享侧：腾讯文档价值是分发（链接/小程序卡片点开即看、免注册可编辑），WPS 小程序在微信里打开聊天中的 Office/PDF。
**启示**：至少需要微信转发/服务号入口、公众号正文+图片完整剪藏、快照防失效、自动补元数据；分享侧做到微信内点开即读（小程序/免注册只读链接），否则协作分发输给腾讯文档。自托管形态下微信剪藏需经官方中转服务或用户自备公众号，架构要预留。
来源：https://sspai.com/post/77731 ；https://yuanxi.hk/seo-review/tools/collaboration/wiznote ；https://yuanxi.hk/seo-review/tools/collaboration/tencent-docs

### 3. 中文排版
英文主题行高 1.3–1.4 套中文会挤，中文舒适行高约 1.7–1.9；全角标点占满格、连续标点应压缩；段落空行 vs 首行缩进两字；中西文自动间距（盘古之白）、标点避头尾、中文无真斜体、加粗需真字重。Obsidian 社区已出专门解法：墨韵主题（text-autospace/line-break: strict、行高 1.8、首行缩进、不用伪斜体、公文模式 GB/T 9704）、版心插件（中文字号三号/小四、中英文分字体、公文/论文标题编号）、Chinese Writing Layout（只改显示不改 Markdown）。通用规范：中英文/数字间空格、全角标点、行高 1.6–1.8、西文字体在前中文 fallback、网页段间距不缩进而 Word/PDF 首行缩进 2 字符（二者勿同用）。
**启示**：默认行高 ~1.75、中西文自动间距、标点挤压/避头尾、中英文分字体、真粗体开箱即对；备「舒适阅读/公文/论文」预设，只改显示不污染原文。思源中文排版口碑证明这是可感知专业度。
来源：https://community.obsidian.md/themes/moyun ；https://community.obsidian.md/plugins/banxin ；https://v110.com/skill/chinese-typography

### 4. 国产系统/信创适配
统信 UOS 应用商店称收录 10 万+ 软件，笔记类供给薄（有道云笔记 UOS 版、印象/幕布靠 Windows 版迁移），原生知识库缺位。头部在补位：WPS Comate 已完成银河麒麟+统信 UOS 原生适配上架（麒麟 V10、UOS V20/V25、x86+ARM64）。政企硬门槛：信创组合矩阵（鲲鹏/飞腾/海光/兆芯/龙芯 × 麒麟/统信 × 达梦/人大金仓 × 东方通等）、数据不出域、纯离线/物理隔离私有化、等保 2.0 三级、国密 SM2/SM4/SM9、细粒度权限、审计日志；公有云 SaaS 基本不适用于中高敏感项目。
**启示**：个人线先做 Linux x86_64/ARM64+Web（Tauri 天然覆盖，麒麟/UOS 多为 Debian 系可跑）；政企线是准入门槛工程（国产数据库、国密、审计、离线交付），架构预留、商业分阶段，不一期硬扛。
来源：https://uniontech.com/uploads/files/2024/0415/mNpg6AjcW1labtNXUH35zmAuDhy62vS57T2PSgf0.pdf ；https://www.51cto.com/article/864475.html ；https://bbs.huaweicloud.com/blogs/496112

### 5. 数据自主/私有化部署需求强度
**个人自托管：真实但圈层化。**动机表述一致（「不想把笔记交给云服务」「私有格式+高昂订阅」）；V2EX 自托管知识库新项目持续出现（Nowen Note Docker 一键+各家 NAS 全支持、EdgeEver Cloudflare/Docker 双模式 2.3k+ Star）；什么值得买有 NAS Docker 搭 Joplin Server 教程（印象涨价找替代，折腾数天，部署摩擦仍高）。本地优先横评结论：本地 Markdown+可选同步、Git 版本管理、与服务商运营风险无关，但备份兜底靠自己。NAS 规模：转引 IDC 口径 2024 年中国家用 NAS 出货 58.5 万台（+33%）、销售额破 12 亿元，预计 2029 年破 192 万台；存量约 300 万台、渗透率 <10%；绿联/极空间把门槛降到千元级。潜在人群在扩，仍是数百万级非大众市场。
**企业私有化：市场大、合规驱动。**转引口径 2025 年中国企业级知识管理市场约 80–120 亿元（口径不一、缺独立交叉验证，引用谨慎），AI 知识库贡献六成以上新增；IDC 口径智能体开发平台私有化约 17.5 亿元 vs 公有云约 2.5 亿元，赛迪预测 2026 年大模型私有化占比 63%；金融/政务/医疗私有化已是标配。协同底座高度集中（钉钉/企业微信/飞书合计覆盖约 92%），独立知识库靠治理、检索命中率与私有化合规切入。
**启示**：个人线把「本地优先+一键 Docker/NAS 部署+Markdown 无损导出」做信任卖点即可，不假设大众自托管；企业私有化是真金白银但销售/交付/合规是另一门生意，架构预留（单镜像、SQLite/PostgreSQL、S3 附件、权限审计）、分阶段进入。
来源：https://www.v2ex.com/amp/t/1198996 ；https://www.v2ex.com/amp/t/1250433 ；https://post.smzdm.com/p/avp6re8m/ ；https://post.smzdm.com/p/al3pd7ep/ ；https://finance.sina.cn/stock/jdts/2026-07-03/detail-inifpusw0380036.d.html ；https://blog.csdn.net/LPCK_20260622/article/details/163689852

---

## 十、综合结论

### 国内市场空位
把六家主流产品按「数据主权 × 功能完整度」摆开，空位清晰：

| 产品 | 本地独立完整 | 块/数据库/双链 | 自托管同步（客户端直连） | 协作/分享 | 导出无损 | 状态 |
|---|---|---|---|---|---|---|
| 思源 | ✅ | ✅（数据库偏轻） | ❌ Docker 仅浏览器端 | ❌ | ⚠️ 丢块语义 | 活跃 |
| 为知 | ⚠️ 云端为主 | ❌ | ✅ 5 人免费（镜像停更） | ⚠️ 异步 | ❌ 无批量 MD | 半停滞 |
| 语雀 | ❌ 纯 SaaS | ⚠️ 数据表弱、无双链 | ❌ 官方不支持 | ✅ | ❌ lakebook+200 篇上限 | 活跃但信任受损 |
| 腾讯文档/ima | ❌ | ⚠️ 智能表格深、无双链 | ⚠️ 企业私有化 500 人起 | ✅✅ 微信分发 | ❌ 不能直出 MD | 活跃 |
| wolai | ❌ 云端唯一事实源 | ✅ | ❌ | ✅ | ⚠️ 有损、批量设卡 | 被收购后近停滞 |
| FlowUs | ❌ 云端优先 | ✅ | ❓ 口径矛盾未证实 | ✅ | ⚠️ 关联易断 | 活跃，创始人分心 |
| **狌狌（既定形态）** | ✅ | 目标 ✅ | ✅ 单镜像自托管 | ✅ | 承诺 ✅ | — |

空位定义：**「思源的数据主权 + Notion/FlowUs 的功能完整 + 为知当年的自托管直连形态（但持续维护）+ 语雀的中文编辑体验」**，目前无人占据。存量迁出人群（语雀宕机/缩水、wolai 收购、为知停滞、Notion 访问与付款）是现成的第一批用户，他们的决策标准已被市场教育完：本地、导出、同步不折腾、别再迁一次。

### 狌狌定位差异化
1. **第一卖点：数据是你的，软件不绑架**。客户端独立完整不注册不联网（对标思源 ¥0 终身口碑），服务端完整可自托管且客户端直连（补思源 Docker 的三大限制、接为知停更留下的位置），同一工作区绑/解绑不迁移——这是六家都没有的组合，要写进产品承诺而非功能列表。
2. **导出与导入做成信任产品**：整库一键 Markdown+附件本地化+CSV/JSON、保留双链与数据库结构、迁移校验报告，全部免费不设卡（直接打语雀 lakebook、wolai 批量设卡、flomo 只给 HTML）；一键导入 Notion/wolai/FlowUs/语雀/Obsidian/思源并明示降级项，迁移成本正是存量用户被锁住的原因。
3. **收费模式避开信任雷**：本地核心免费完整，同步/协作/托管收费；个人锚点 99–159 元/年区间或思源式买断同步；AI BYOK+可关，不做点数月清零、不把 MCP/API 锁最高档（语雀教训）；公开分享、批量导出、离线永不进付费墙。
4. **性能与移动端一等公民**：FlowUs/wolai 的核心抱怨是卡、慢、怕丢而非功能少；万页库、长文档、多表格页、移动冷启动与搜索延迟做公开基准。本地 SQLite+CRDT 的架构天然占优，要把优势变成可验证承诺。
5. **存续信任产品化**：公开数据格式、停服导出承诺、更新日志、备份校验——回应 wolai 收购后遗症与为知停更焦虑，比大厂背书管用。

### 中文场景必须做好的功能清单
**一期必须（入场券+差异化）：**
- 中文全文搜索：预分词（jieba 类）或 trigram+双字兜底，BM25 相关度+标题加权+拼音首字母+同义词/别名+自定义词典，自然搜索优先、语法后置；附件/OCR 全文纳入索引。本地 FTS5 裸 unicode61 不可用，架构期定案。
- 中文排版默认正确：行高 ~1.75、中西文自动间距、标点挤压/避头尾、中英文分字体、真粗体、不用伪斜体；斜杠菜单支持拼音呼出（wolai 口碑点）、中文顿号快捷键。
- 微信/网页剪藏：浏览器扩展正文剪藏+快照防失效、公众号图文完整存档（图片本地化）、自动补标题/作者/来源/时间元数据；微信转发入口（服务号/小程序）架构预留中转方案，自托管用户可自备。
- 低摩擦速记：全局快捷键/移动小组件/分享菜单一键入收件箱，分类后置（flomo 级摩擦）；收件箱整理流（剪藏与速记统一入口）。
- 分享分发：免注册只读链接、微信内点开即读（适配微信内置浏览器）、密码/有效期；公开页免费不带强制广告声明。
- 无损导出/导入：见上，免费全量。
- 支付宝/微信付款（Notion 付款痛点反面教材）、中文发票/报销友好（团队版）。

**二期增强：**
- 回顾机制（每日回顾/随机漫步，flomo 留存验证）、标注回顾（Cubox 验证）。
- 公文/论文排版预设（首行缩进、字号、标题编号、GB/T 9704 公文模式）。
- 模板市场与中文模板（个人规划/项目/读书/求职等本土场景）。
- 麒麟/UOS 适配验证（Linux 包先行）、ARM64 客户端；政企私有化（国产数据库、国密、审计、等保）作为独立商业线评估。
- AI 深度结合：跨库问答带引用、BYOK 多模型（含国产 DeepSeek/豆包/通义）、MCP/API 开放不锁档。

### 风险提示
- 个人自托管人群是数百万级圈层市场，增长靠 NAS 普及与信任事件（宕机/停服/涨价）驱动，不能按大众 SaaS 模型预期；官方托管同步是收入主体，自托管是信任与口碑引擎。
- 微信剪藏依赖微信生态规则（印象笔记被接口规则打残的前例），入口要多路冗余（扩展/邮箱/分享/API），不单押服务号。
- 企业私有化市场大但交付重，协同底座被钉钉/企业微信/飞书占 92%，独立产品切入靠合规与检索治理，不要一期分散兵力。
- 多维表要做就做深（腾讯智能表格六视图+自动化+字段权限是免费档标杆），浅做语雀水平的数据表没有竞争力；块编辑+数据库+双链三者齐全才是类 Notion 完整形态。
