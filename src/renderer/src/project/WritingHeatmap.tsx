import { memo, useEffect, useState } from "react";
import { localDay } from "../../../domain/writingActivity";

const fullDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long" });

export const WritingHeatmap = memo(function WritingHeatmap() {
  const [today, setToday] = useState(() => new Date());
  const [levels, setLevels] = useState(new Map<string, number>());
  useEffect(() => {
    void window.hobbes.writingActivity().then(days => setLevels(new Map(days.map(d => [d.day, d.level]))));
    const midnight = new Date(today);
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => setToday(new Date()), midnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [today]);

  const date = new Date(today);
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - today.getDay() - 52 * 7);
  const cells = [];
  for (let i = 0; i <= 52 * 7 + today.getDay(); i++) {
    const day = localDay(date);
    const column = Math.floor(i / 7) + 2;
    if (date.getDate() === 1 && column < 54) {
      cells.push(<span key={"month-" + day} style={{ gridColumn: column, gridRow: 1 }}>{date.getMonth() + 1}月</span>);
    }
    cells.push(<time key={day} dateTime={day} aria-label={fullDate.format(date)}
      style={{ gridColumn: column, gridRow: date.getDay() + 2 }} data-level={levels.get(day) ?? 0} />);
    date.setDate(date.getDate() + 1);
  }
  return <div className="writing-heatmap" role="group" aria-label="写作日历">
    {["一", "三", "五"].map((day, index) =>
      <span key={day} style={{ gridColumn: 1, gridRow: 3 + index * 2 }}>{day}</span>)}
    {cells}
  </div>;
});
