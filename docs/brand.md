# 迷谷 MIGU 品牌

## 名字

出自《山海经·南山经》招摇之山：「有木焉，其状如谷而黑理，
其华四照，其名曰迷谷，佩之不迷。」

发光之木、佩之不迷，对应知识库的本分：存得下，找得回。
2027-01-02 用户定版「迷谷 MIGU」。

## 图标定版（D 五叶树，用户选定）

五叶树：奶白树干与五片叶、一颗红果。系统图标（桌面 Dock /
任务栏 / 安装包、Android 启动图标）固定朱砂底版，构建时定版；
应用内 Logo 可选六种配色（朱砂 / 深青 / 墨松 / 藏蓝 / 暖橙 /
紫棠），吉祥物围巾色与配色主题随之切换，主题跟随默认开。
六色 Logo / 吉祥物图在 apps/client/public/brand/，配色定义在
apps/client/src/brand.ts，配色主题变量在 styles.css。
高清母版 2048px，成品在 brand/final/：
migu-icon-{2048,1024,512,256,128,64,32,16}.png + 单色版
（migu-icon-mono-{white,black}-1024.png）。
全平台图标（Tauri 桌面/Android/iOS、PWA）均由朱砂版母版生成。

## 吉祥物定版

提灯叶精灵：奶白圆身、五片叶冠、朱砂围巾、手提叶形灯笼。
定妆文件在 brand/：mascot-final-main.png（主图）、
mascot-final-turnaround.webp（三视图）、
mascot-final-expressions.webp（六表情）、
mascot-final-poses.webp（六姿势）。
空状态图 apps/client/public/mascot-main.png 为主图去底版；
六色吉祥物 apps/client/public/brand/mascot-*.webp 与主图均为真透明底
（alpha 羽化边缘、无奶白方块/白边，手臂旁封闭奶白口袋已去掉，
脚下地影为半透明暖灰影，深色与六配色主题下都融合）。

## 配色

朱砂 #D63A2A（系统图标定版）/ 深青 #124D5C / 墨松 #183428 /
藏蓝 #1B2A52 / 暖橙 #D96C27 / 紫棠 #6B2D5B；奶白 #FAF6EF。
界面中性化配色不变，品牌色只作点缀。
