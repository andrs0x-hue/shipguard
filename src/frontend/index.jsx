// ShipGuard issue panel (UI Kit only — every component comes from
// @forge/react, per the project AGENTS.md; no <div>, no third-party UI).
// Shows the Ship Score 0-100 for the work item open on screen, the verdict
// (GO / CAUTION / NO-GO) and the reasons behind the score.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Heading, Lozenge, Stack, SectionMessage, Spinner, DynamicTable } from '@forge/react';
import { invoke } from '@forge/bridge';

const VERDICT_STYLE = {
  GO: { appearance: 'success', text: 'GO — no ship risks found' },
  CAUTION: { appearance: 'moved', text: 'CAUTION — fix the top reasons first' },
  'NO-GO': { appearance: 'removed', text: 'NO-GO — do not ship yet' },
};

const App = () => {
  const [result, setResult] = useState(null);

  useEffect(() => {
    invoke('getShipScore', {}).then(setResult).catch((e) => setResult({ error: String(e?.message || e) }));
  }, []);

  if (!result) {
    return (
      <>
        <Spinner size="medium" label="Scoring ship readiness…" />
        <Text>Scoring ship readiness…</Text>
      </>
    );
  }

  if (result.error) {
    return (
      <SectionMessage title="ShipGuard could not score this item" appearance="error">
        <Text>{result.error}</Text>
      </SectionMessage>
    );
  }

  const style = VERDICT_STYLE[result.verdict] || VERDICT_STYLE.CAUTION;

  return (
    <Stack space="space.200">
      <Heading size="medium">ShipGuard — Ship Score {result.score}/100</Heading>
      <Text>
        {result.key} · {result.summary || ''} · {result.status || ''}
      </Text>
      <Lozenge appearance={style.appearance}>{result.verdict}</Lozenge>
      <Text>{style.text}</Text>
      {result.confidence && <Text>Confidence: {result.confidence}.</Text>}

      {result.reasons && result.reasons.length > 0 && (
        <DynamicTable
          head={{ cells: [{ key: 'reason', content: 'Why', isSortable: false }] }}
          rows={(result.reasons || []).map((reason, i) => ({
            key: `reason-${i}`,
            cells: [{ key: `reason-${i}`, content: reason }],
          }))}
        />
      )}

      {result.notes && result.notes.length > 0 && (
        <SectionMessage title="Incomplete data" appearance="warning">
          <Text>{result.notes.join(' ')}</Text>
        </SectionMessage>
      )}

      <Text>Ask ShipGuard in Rovo chat: “which issues are riskiest to ship?”</Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
