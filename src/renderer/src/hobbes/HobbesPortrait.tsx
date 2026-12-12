import type { CruiseStatusView } from "../../../domain/cruise";
import type { StuckActivity } from "../../../shared/stuck";
import type { StoryTaskInput } from "../../../shared/story";
import { titles } from "../side/RightSidebar";
import { poseForStuckActivity, type HobbesPose } from "../../../shared/hobbes";
import writing from "../assets/hobbes/writing.png";
import reading from "../assets/hobbes/reading.png";
import thinking from "../assets/hobbes/thinking.png";
import sleeping from "../assets/hobbes/sleeping.png";

const images = { writing, reading, thinking, sleeping };
const labels = {
  writing: "Hobbes 正在整理思路……", reading: "Hobbes 正在阅读……",
  thinking: "Hobbes 正在思考……", sleeping: "Hobbes 正在打盹。"
};

export type HobbesActivity = {
  story?: StoryTaskInput["target"] | null;
  cruise: CruiseStatusView | null;
  stuck: { busy: boolean; activity: StuckActivity | null };
  review: { busy: boolean; activity: string | null; pose: HobbesPose | null };
};

export function hobbesView({ cruise, stuck, review, story }: HobbesActivity): { pose: HobbesPose; label: string } {
  if (review.busy) {
    const pose = review.pose ?? "thinking";
    return { pose, label: review.activity ?? labels[pose] };
  }
  if (stuck.busy) {
    const pose = stuck.activity ? poseForStuckActivity(stuck.activity.status) : "thinking";
    return { pose, label: stuck.activity?.label ?? labels[pose] };
  }
  if (story === "reader") return { pose: "reading", label: "模拟读者正在阅读……" };
  if (story) return { pose: "writing", label: `正在整理${titles[story]}……` };
  if (cruise?.lastStatus === "running") {
    const pose = cruise.activity === "maintaining-memory" ? "writing"
      : (cruise.activity === "reading" || cruise.activity === "remembering") ? "reading" : "thinking";
    return { pose, label: cruise.label };
  }
  return { pose: "sleeping", label: labels.sleeping };
}

export function HobbesPortrait(props: HobbesActivity): React.JSX.Element {
  const { pose, label } = hobbesView(props);
  return <section className="hobbes-home" aria-label="Hobbes 状态">
    <div className="hobbes-image-slot" data-pose={pose}>
      <img src={images[pose]} alt="" width={512} height={512} draggable={false} />
    </div>
    <p title={label}>{label}</p>
  </section>;
}
