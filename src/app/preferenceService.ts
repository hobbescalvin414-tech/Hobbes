import type { EditorPreferences } from "../domain/preferences";
import type { Store } from "../storage/Store";

export class PreferenceService {
  constructor(private readonly store: Store) {}

  getEditor(): EditorPreferences {
    return this.store.getEditorPreferences();
  }

  updateEditor(value: EditorPreferences): EditorPreferences {
    return this.store.updateEditorPreferences(value);
  }
}
