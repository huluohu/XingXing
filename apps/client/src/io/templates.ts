// 内置模板：内容真实可用（结构+引导语），不是占位空壳。
// 用户模板存本地库（Storage.listTemplates），与内置同在模板库浮层展示。

export interface BuiltinTemplate {
  id: string;
  name: string;
  icon: string;
  desc: string;
  /** 建页标题；{date} 替换为当天日期。 */
  title: string;
  blocks: () => unknown[];
}

type Inline = { type: "text"; text: string; styles: Record<string, unknown> };
const t = (text: string, styles: Record<string, unknown> = {}): Inline[] => [
  { type: "text", text, styles },
];
let seq = 0;
const b = (
  type: string,
  content?: Inline[],
  props: Record<string, unknown> = {},
  children: unknown[] = [],
) => {
  seq += 1;
  return { id: `tpl-${Date.now()}-${seq}`, type, props, content, children };
};
const h = (level: number, text: string) => b("heading", t(text), { level });
const p = (text = "") => b("paragraph", t(text));
const li = (text: string) => b("bulletListItem", t(text));
const check = (text: string) => b("checkListItem", t(text), { checked: false });
const quote = (text: string) => b("quote", t(text));

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: "meeting",
    name: "会议纪要",
    icon: "🗂️",
    desc: "议题、结论、行动项，一次记清",
    title: "会议纪要 {date}",
    blocks: () => [
      p("时间：　地点：　参会人：　记录人："),
      h(2, "议题"),
      li("议题一：背景与目标"),
      li("议题二：待决策事项"),
      h(2, "讨论要点"),
      p("记下关键分歧与依据，而不是流水账。谁主张什么、为什么。"),
      h(2, "结论"),
      li("已达成一致的事项，写清口径"),
      li("暂缓事项与复议时间"),
      h(2, "行动项"),
      check("事项 —— 负责人 —— 截止日期"),
      check("事项 —— 负责人 —— 截止日期"),
      h(2, "下次会议"),
      p("时间与预备议题。"),
    ],
  },
  {
    id: "diary",
    name: "日记",
    icon: "🌙",
    desc: "今天发生了什么，留给往后的自己",
    title: "{date} 日记",
    blocks: () => [
      quote("佩之不迷，存得下，找得回。"),
      h(2, "今天"),
      p("发生了什么、见了谁、有什么感受，想到哪写到哪。"),
      h(2, "三件小事"),
      li("值得记住的一件"),
      li("学到的一件"),
      li("想感谢的一件"),
      h(2, "明天"),
      check("最重要的一件事"),
      check("顺手能做完的一件"),
    ],
  },
  {
    id: "reading",
    name: "读书笔记",
    icon: "📖",
    desc: "摘录、批注、自己的话分开记",
    title: "《》读书笔记",
    blocks: () => [
      p("作者：　出版：　开始读：　读完：　评分：☆☆☆☆☆"),
      h(2, "一句话概括"),
      p("这本书到底在说什么，用自己的话写，不抄腰封。"),
      h(2, "摘录与批注"),
      quote("摘一句原文。"),
      p("批注：为什么这句重要，它改变了你什么看法。"),
      h(2, "结构"),
      li("第一部分讲了什么"),
      li("第二部分讲了什么"),
      h(2, "我的收获"),
      check("可以立刻用上的一点"),
      check("想继续深挖的一个问题"),
    ],
  },
  {
    id: "project",
    name: "项目计划",
    icon: "🎯",
    desc: "目标、里程碑、风险，先写清再动手",
    title: "项目计划",
    blocks: () => [
      h(2, "目标"),
      p("做成什么样算成功？写可验证的标准，不写愿望。"),
      h(2, "背景"),
      p("为什么现在做、不做会怎样、已有方案为什么不够。"),
      h(2, "里程碑"),
      check("M1：最小可用版本 —— 日期"),
      check("M2：核心功能齐 —— 日期"),
      check("M3：发布与复盘 —— 日期"),
      h(2, "分工"),
      li("负责人："),
      li("协作方："),
      h(2, "风险与对策"),
      li("风险一 → 对策"),
      li("风险二 → 对策"),
    ],
  },
  {
    id: "weekly",
    name: "周报",
    icon: "📅",
    desc: "本周完成、下周计划、需要支持",
    title: "周报 {date}",
    blocks: () => [
      h(2, "本周完成"),
      li("事项 + 结果（带数字更好）"),
      li("事项 + 结果"),
      h(2, "进行中"),
      li("事项 —— 进度 —— 预计完成"),
      h(2, "下周计划"),
      check("优先级最高的一件"),
      check("其次的一件"),
      h(2, "问题与需要的支持"),
      p("卡在哪、需要谁、什么时候要。没有就写无。"),
    ],
  },
  {
    id: "blank-note",
    name: "灵感速记",
    icon: "💡",
    desc: "先记下来，整理是之后的事",
    title: "灵感 {date}",
    blocks: () => [
      p("一句话先把想法抓住，展开写在下面。"),
      h(2, "展开"),
      li("为什么这个想法有意思"),
      li("最小验证方式是什么"),
      h(2, "下一步"),
      check("今天就能做的一小步"),
    ],
  },
];

/**
 * 技能页骨架（kind=skill，Agent Skills 格式预留）：
 * frontmatter 代码块（name/description）+ 触发场景/步骤/输出格式。
 * 本期只预留页面类型与编辑，不做执行宿主（见 docs/ai-integration.md）。
 */
export function skillPageBlocks(): unknown[] {
  return [
    b(
      "codeBlock",
      t(
        "---\nname: my-skill\ndescription: 一句话说清这个技能做什么、什么时候用（Agent 靠它决定是否加载）\n---",
      ),
      { language: "yaml" },
    ),
    h(2, "触发场景"),
    p("什么情况下用这个技能：用户说什么、出现什么材料时触发。"),
    h(2, "步骤"),
    li("第一步：先做什么（查哪些页面、读什么材料）"),
    li("第二步：怎么处理（规则、口径、注意事项）"),
    li("第三步：产出落到哪里（新建页面 / 追加到某页 / 直接回复）"),
    h(2, "输出格式"),
    p("产出的结构与格式要求：标题怎么起、包含哪些小节、长度与语气。"),
  ];
}
