import type { ProjectData } from "../domain/project";
import type { Store } from "../storage/Store";

export class ProjectService {
  constructor(private readonly store: Store) {}

  open(): ProjectData {
    return this.store.openProject();
  }
}
