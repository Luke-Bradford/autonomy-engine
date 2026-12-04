import { CheckboxField } from '../../lib/form/CheckboxField';
import { configFieldTitle, type ConfigField } from './configForm';

/**
 * #1768 — Copy's Key columns as a choice of the sink columns the mapping
 * writes (catalogue §4.1), in place of the generic one-per-line list. The
 * control's value is still that list's text, so Apply and the JSON view are
 * unchanged. A key already in the draft that no mapping row writes any more
 * stays drawn, ticked, so it can be unticked: save refuses it, and hiding it
 * would leave a key nobody can see.
 */
export function KeyColumnsChoice({
  field,
  value,
  mapped,
  onChange,
}: {
  field: ConfigField;
  value: string;
  /** The sink columns the draft mapping writes, in mapping order. */
  mapped: readonly string[];
  onChange: (next: string) => void;
}) {
  const label = configFieldTitle(field);
  const keys = value.split('\n').filter((k) => k !== '');
  const ticked = new Set(keys);
  const choices = [...new Set([...mapped, ...keys])];
  const toggle = (column: string, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(column);
    else next.delete(column);
    onChange(choices.filter((c) => next.has(c)).join('\n'));
  };
  return (
    <div className="config-field config-choice-set" role="group" aria-label={label}>
      <div className="object-list-label help-row">
        <span>{label}</span>
        {keys.length === 0 && (
          <span className="page-hint">None ticked uses the table&rsquo;s primary key.</span>
        )}
      </div>
      <div className="config-choices">
        {choices.map((column) => (
          <CheckboxField
            key={column}
            label={column}
            name={column}
            checked={ticked.has(column)}
            onChange={(on) => toggle(column, on)}
          />
        ))}
      </div>
    </div>
  );
}
