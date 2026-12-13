export const strikeInstructions = {
  id: "manuscript-strike",
  text: "正文中 <del>…</del> 是作者划掉的旧稿。理解情节、评稿和整理记忆时以未划掉的正文为准。"
};

/** Trusted reading guidance shared by tasks that can explore manuscript text. */
export const manuscriptReadingInstructions = {
  id: "manuscript-reading-v4",
  text: "不要吝啬使用上下文。可读全文、整章或分段阅读，结合批注按需重读。摘要不能代替原文。每章非空自然段从 1 编号，单篇按全文编号。标题与空段不计，引用和列表中的段落计入，段内换行不另起段。〔第 1 段〕等定位标记不属于正文。" + strikeInstructions.text
};
