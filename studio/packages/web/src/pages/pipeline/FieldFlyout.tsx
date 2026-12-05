import type { ComponentProps } from 'react';
import type { FieldPicker, PickerTarget } from './ConfigFieldControl';
import { ExpressionPicker } from './ExpressionPicker';
import { fieldPickerProps, type CaretInsert } from './useCaretInsert';

/**
 * The U8a flyout for one caret-tracked text control (#1286): shown only when the
 * field has a `picker` and a `target`, and wired to the control's caret by
 * `fieldPickerProps`. ONE copy for the config form's field, `PickableInput` and
 * the ⤢ editor, so a change to the gate or the wiring is made once.
 *
 * It renders only the flyout. Each site keeps its own label markup: the config
 * form pairs its label by `htmlFor` (`LabelledControl`, since a label may not
 * wrap a textarea), `PickableInput` wraps its input. Either way the flyout is a
 * SIBLING of the label, never inside it, or its button joins the control's name.
 */
export function FieldFlyout({
  caret,
  picker,
  target,
  text,
  onChange,
  fieldName,
  ...rest
}: {
  caret: Pick<CaretInsert, 'insert' | 'functionOptions'>;
  picker: FieldPicker | undefined;
  target: PickerTarget | undefined;
  text: string;
  onChange: (next: string) => void;
  fieldName: string;
} & Pick<ComponentProps<typeof ExpressionPicker>, 'compact' | 'keepFocus' | 'after'>) {
  if (picker === undefined || target === undefined) return null;
  return (
    <ExpressionPicker
      fieldName={fieldName}
      {...rest}
      {...fieldPickerProps(caret, picker, target, text, onChange)}
    />
  );
}
