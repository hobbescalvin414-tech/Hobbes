import type { BrowserWindow } from "electron";
import { z } from "zod";
import type { CharacterReports } from "../app/characterReports";
import type { CruiseController } from "../app/cruise";
import { characterRequest } from "../domain/characterReport";
import { channels } from "../shared/channels";
import { windowIpc } from "./windowIpc";

export function registerCharacterIpc(window: BrowserWindow, reports: CharacterReports, cruise: CruiseController, current: () => string | null | undefined) {
  const handle = windowIpc(window);
  const project = characterRequest.pick({ projectId: true });
  const request = z.strictObject({ requestId: z.uuid() });
  const ensureCurrent = (projectId: string) => {
    if (projectId !== current()) throw new Error("项目已切换。");
  };
  let active: { requestId: string; controller: AbortController; done: Promise<unknown> } | undefined;
  handle(channels.characterHistory, value => {
    const { projectId } = project.parse(value);
    ensureCurrent(projectId);
    return reports.list(projectId);
  });
  handle(channels.saveCharacter, value => {
    const { projectId, id } = project.extend({ id: z.uuid() }).parse(value);
    ensureCurrent(projectId);
    return reports.save(projectId, id);
  });
  handle(channels.startCharacter, value => {
    const { requestId, ...input } = characterRequest.extend(request.shape).parse(value);
    ensureCurrent(input.projectId);
    if (active) throw new Error("人物报告正在生成。");
    const controller = new AbortController();
    const done = cruise.beginInteractive(input.projectId).then(async () => {
      try {
        ensureCurrent(input.projectId);
        return await reports.start(input, controller.signal);
      } finally {
        cruise.endInteractive(input.projectId);
      }
    }).finally(() => { active = undefined; });
    active = { requestId, controller, done };
    return done;
  });
  const cancel = async () => {
    const task = active;
    task?.controller.abort();
    await task?.done.catch(() => undefined);
  };
  handle(channels.cancelCharacter, value => {
    if (request.parse(value).requestId === active?.requestId) return cancel();
  });
  return cancel;
}
