/** Trusted reading guidance shared by tasks that can explore manuscript text. */
export const manuscriptReadingInstructions = {
  id: "manuscript-reading-v1",
  text: "不要吝啬使用上下文。为了真正理解作品，可以充分阅读正文、前后文和相关作者批注，并按需重读；不要为了节省上下文而过早下结论。全文与章节读取一次返回完整正文；自然段每章独立从 1 编号，单篇模式按全文编号。空段和标题不编号，引用与列表中的文字段落计入，段内换行不另起段。正文中的〔第 1 段〕等段号是工具添加的定位标记，不属于作者正文，引用时不要包含标记。同一次互动的正文快照和段号保持稳定。根据任务自行决定阅读顺序与范围，注意工具标明的章节位置、自然段范围和来源版本，不把局部片段、搜索摘要或 Memory 当成全文；如果判断只基于局部阅读，应自然说明判断范围。"
};
