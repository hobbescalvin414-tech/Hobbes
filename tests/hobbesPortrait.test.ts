import { describe, expect, it } from "vitest";
import { hobbesView, type HobbesActivity } from "../src/renderer/src/hobbes/HobbesPortrait";
import { poseForStuckActivity } from "../src/shared/hobbes";

const idle: HobbesActivity = { cruise: null, stuck: { busy: false, activity: null }, review: { busy: false, activity: null, pose: null } };

describe("Hobbes portrait state", () => {
  it("shows active interaction state even when cruising is off, and sleeps after completion", () => {
    expect(hobbesView(idle).pose).toBe("sleeping");
    expect(hobbesView({ ...idle, review: { busy: true, activity: "正在读", pose: "reading" } })).toEqual({ pose: "reading", label: "正在读" });
    expect(hobbesView({ ...idle, review: { busy: false, activity: "old status", pose: "writing" } }).pose).toBe("sleeping");
    expect(hobbesView({ ...idle, stuck: { busy: true, activity: null } }).pose).toBe("thinking");
  });
  it("distinguishes reading Memory from maintaining Memory and preparing a response", () => {
    expect(poseForStuckActivity("reading-memory")).toBe("reading");
    expect(poseForStuckActivity("maintaining-memory")).toBe("writing");
    expect(poseForStuckActivity("preparing-result")).toBe("writing");
    expect(poseForStuckActivity("still-working")).toBe("thinking");
  });
  it("maps cruise work and lets interactive work take visual priority", () => {
    const cruise: NonNullable<HobbesActivity["cruise"]> = {
      projectId: "p", mode: "quiet", lastStatus: "running", sessionRunCount: 1, activity: "maintaining-memory", label: "整理 Memory"
    };
    expect(hobbesView({ ...idle, cruise }).pose).toBe("writing");
    expect(hobbesView({ ...idle, cruise: { ...cruise, activity: "reading" } }).pose).toBe("reading");
    expect(hobbesView({ ...idle, cruise: { ...cruise, activity: "thinking" } }).pose).toBe("thinking");
    expect(hobbesView({ ...idle, cruise, review: { busy: true, activity: null, pose: "reading" } }).pose).toBe("reading");
    expect(hobbesView({ ...idle, cruise: { ...cruise, lastStatus: "failed" } }).pose).toBe("sleeping");
  });
});
