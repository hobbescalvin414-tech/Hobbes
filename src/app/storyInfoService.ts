import type { StoryInfo } from "../domain/storyInfo";
import type { Store } from "../storage/Store";

export class StoryInfoService {
  constructor(private readonly store: Store) {}

  update(projectId: string, title: string, description: string, expectedRevision: number): StoryInfo {
    return this.store.updateStoryInfo({ projectId, title, description, expectedRevision });
  }
}
