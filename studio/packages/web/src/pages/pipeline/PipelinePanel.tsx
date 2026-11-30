import { useStore } from 'zustand';
import { createCanvasStore } from './canvasStore';
import { PipelineGeneral } from './PipelineGeneral';
import { ContractSection, OutputRow, ParamRow, VariableRow } from './ContractEditor';
import { OUTPUT_COLUMNS, PARAM_COLUMNS, VARIABLE_COLUMNS } from './contractColumns';
import { PanelTabs } from './PanelTabs';
import { type PipelineTab } from '../../stores/uiStore';

/**
 * U16 — the PIPELINE-level property panel: the typed `params` (inputs) and
 * `outputs` (declared results) contract.
 *
 * Placement is the nothing-selected slot (once a hint; since #1477 OR29 it opens
 * straight onto the tabs, with Paste moved to the dock's header).
 * That is the ADF pattern — click the canvas background to edit the pipeline
 * itself — and it needs no new shell chrome. The spec's U16 row calls for a
 * BOTTOM-pane tab; the bottom pane does not exist yet, and building one is shell
 * work this ticket does not own, so the editor lands where the canvas can
 * actually reach it today and moves when that pane arrives.
 *
 * Exported for its own tests, the same reason `EdgePanel`/`NodePanel` are.
 */
export function PipelinePanel({
  store,
  tab,
  onTab,
}: {
  store: ReturnType<typeof createCanvasStore>;
  /** #844 — the dock's lifted tab choice; see `PanelTabs`. */
  tab?: PipelineTab;
  onTab?: (tab: PipelineTab) => void;
}) {
  const params = useStore(store, (s) => s.params);
  const outputs = useStore(store, (s) => s.outputs);
  const variables = useStore(store, (s) => s.variables);

  return (
    <section className="property-panel" aria-label="Properties">
      {/* #1477 OR29 — named for assistive tech, not drawn: the tabs below
          (Parameters · Variables · Outputs · General) already say this is the
          pipeline, and the line they would cost puts the first row lower. */}
      <h2 className="visually-hidden">Pipeline</h2>

      {/* #844 — the U16 contract editor, as the dock's pipeline-level tabs (ADF's
          Parameters / Output). Each section keeps its heading inside its tab, so
          a panel read on its own still says what it is. */}
      <PanelTabs
        label="Pipeline properties"
        selected={tab}
        onSelect={onTab}
        tabs={[
          {
            key: 'params',
            label: 'Parameters',
            content: (
              <ContractSection
                heading="Parameters"
                hint={
                  <>
                    The typed inputs a run supplies. Referenced as <code>{'${params.name}'}</code>,
                    and what a trigger binds its values to. Leave a default blank for no default.
                  </>
                }
                columns={PARAM_COLUMNS}
                count={params.length}
                addLabel="Add parameter"
                onAdd={() => store.getState().addParam()}
              >
                {params.map((p, i) => (
                  <ParamRow key={i} store={store} index={i} param={p} />
                ))}
              </ContractSection>
            ),
          },
          {
            key: 'variables',
            label: 'Variables',
            content: (
              <ContractSection
                heading="Variables"
                hint={
                  // #844 V5 — the set/append activities now write a variable.
                  <>
                    Named values a run holds from start to finish, read as{' '}
                    <code>{'${vars.name}'}</code>. Every run starts each one at its default; a Set
                    variable activity changes it.
                  </>
                }
                columns={VARIABLE_COLUMNS}
                count={variables.length}
                addLabel="Add variable"
                onAdd={() => store.getState().addVariable()}
              >
                {variables.map((v, i) => (
                  <VariableRow key={i} store={store} index={i} variable={v} />
                ))}
              </ContractSection>
            ),
          },
          {
            key: 'outputs',
            label: 'Outputs',
            content: (
              <ContractSection
                heading="Outputs"
                hint="The results this pipeline declares to a caller."
                columns={OUTPUT_COLUMNS}
                count={outputs.length}
                addLabel="Add output"
                onAdd={() => store.getState().addOutput()}
              >
                {outputs.map((o, i) => (
                  <OutputRow key={i} store={store} index={i} output={o} />
                ))}
              </ContractSection>
            ),
          },
          {
            // #1 F8a — ADF's pipeline properties (description, annotations).
            // Last, so the dock still opens on Parameters.
            key: 'general',
            label: 'General',
            content: <PipelineGeneral store={store} />,
          },
        ]}
      />
    </section>
  );
}
