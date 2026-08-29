# Interaction Model

## Attention model

Hobbes has continuous understanding of the project, but it does not maintain a visually continuous conversation.

The working states are:

### Writing

The manuscript is dominant. AI observes quietly and may leave a low-attention signal without revealing or expanding advice.

### Return

When reopening a project, the manuscript appears immediately. A dismissible prompt may offer to restore the previous creative state: last edits, unresolved intentions, recent notes, and a compact summary of earlier AI interaction.

The user may ignore it and write immediately.

### Stuck

The author selects text or places the cursor at a break, opens a comment-like surface, and chooses the fixed entry **Stuck?**.

The AI uses the anchored passage, surrounding manuscript, project memory, and author notes. It begins with one compact observation or question rather than generating prose.

A typical exchange is intentionally short:

1. The author describes the difficulty.
2. AI asks a focusing question.
3. The author answers.
4. AI offers a concise reframing or direction.
5. The interaction is discarded or saved back into the project.

After roughly two rounds, the interface should encourage closure. A deeper discussion remains possible through a separate, intentional action rather than infinite scrolling.

When possible, the response begins by naming what the selected passage already accomplishes. This must be specific and grounded in the text, not generic praise. Recognition demonstrates understanding and can provide companionship without distracting from the work.

### Review

The author explicitly requests a broader view of characters, clues, structure, reader understanding, or inconsistencies.

Sharp criticism is an opt-in review mode. It challenges the author's preferences and describes possible reader effects without declaring objective literary quality.

## Progressive specificity

AI assistance should move through these levels only as requested:

1. Describe what it notices.
2. Identify missing information or tension.
3. Ask a focusing question.
4. Offer possible directions.
5. Provide example prose.

The default stops as early as possible.

## Author inputs

### Manuscript

Text that is part of the work.

### Author annotation

Intent, decisions, or private context anchored to a passage. This has the highest authority.

### Inspiration card

A scene, image, line, possibility, or setting that has not yet found a place in the manuscript.

### Optional structured views

Character, world, and timeline records may be edited manually or inferred from the manuscript. Manual maintenance is never required.

## AI outputs

### AI observation candidate

An observation, inference, uncertainty, or suggestion anchored to text. It remains in local AI-private working state and is not persisted as a user-visible annotation. The author may explicitly turn a useful result into an author annotation.

### Project understanding

An on-demand view of what AI currently believes about characters, events, clues, and reader knowledge. It stays hidden by default but is inspectable and correctable.

### Saved discussion result

A short interaction may be discarded, saved as an author annotation, or converted into an inspiration card.

Labels such as `clue`, `background needed`, or `motivation` classify artifacts but do not replace them.

The preferred successful ending is not another question from the AI. It is a saved decision followed by the AI quietly withdrawing so the author can resume writing.

## Truth and uncertainty

Hobbes distinguishes:

- facts explicitly stated by the author;
- facts established in the manuscript;
- likely reader interpretations at the current point;
- uncertain AI inferences.

The default authority order is:

1. explicit author intent;
2. manuscript evidence;
3. AI inference.

Contradictions are prompts for clarification, not errors to repair automatically.

The initial relationship visualization should prioritize what a reader may currently understand. The author's hidden truth can remain in annotations and inspiration cards until a second view becomes necessary.

## Persona

One project has one stable companion persona so the relationship can accumulate over time. Reader, editor, teacher, and sharp critic are temporary lenses used by that companion, not separate personalities.
