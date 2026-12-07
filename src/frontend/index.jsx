// ShipGuard issue panel (UI Kit only — every component comes from
// @forge/react, per the project AGENTS.md; no <div>, no third-party UI).
// Shows the Ship Score 0-100 for the work item open on screen, the verdict
// (GO / CAUTION / NO-GO) and the reasons behind the score. Reasons come
// from the scored details (fired signals + applied caps), most expensive
// first — the panel never re-sorts or re-words the backend's reasons.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Heading, Lozenge, Stack, SectionMessage, Spinner, DynamicTable, Button } from '@forge/react';
import { invoke } from '@forge/bridge';

const VERDICT_STYLE = {
  GO: { appearance: 'success', text: 'GO — no ship risks found' },
  CAUTION: { appearance: 'moved', text: 'CAUTION — fix the top reasons first' },
  'NO-GO': { appearance: 'removed', text: 'NO-GO — do not ship yet' },
};

// One reason row from a scored detail: a cap's label already carries its
// "(before → limit)" transition, so it gets no redundant "(-N)" suffix.
const reasonText = (d) => (d.state === 'capped' ? d.label : `${d.label} (-${d.points})`);

const App = () => {
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    invoke('getShipScore', {})
      .then((r) => setResult(r))
      .catch((e) => setResult({ error: String(e?.message || e) }))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  if (loading && !result) {
    return <Spinner size="medium" label="Scoring ship readiness…" />;
  }

  if (result && result.error) {
    return (
      <Stack space="space.200">
        <SectionMessage title="ShipGuard could not score this item" appearance="error">
          <Text>{result.error}</Text>
        </SectionMessage>
        <Button onClick={load} isDisabled={loading}>Refresh</Button>
      </Stack>
    );
  }

  if (!result) {
    return <Spinner size="medium" label="Scoring ship readiness…" />;
  }

  const style = VERDICT_STYLE[result.verdict] || VERDICT_STYLE.CAUTION;

  // Reasons: fired signals + applied caps, most expensive first.
  const details = Array.isArray(result.details) ? result.details : [];
  const reasons = details
    .filter((d) => d.state === 'fired' || d.state === 'capped')
    .sort((a, b) => b.points - a.points);

  // When the To Do cap is the only reason, say so plainly: the work has
  // not started, it is not a list of defects to fix.
  const firedCount = details.filter((d) => d.state === 'fired').length;
  const capped = details.filter((d) => d.state === 'capped');
  const onlyTodoCap = result.verdict === 'CAUTION' && firedCount === 0 && capped.length === 1 && capped[0].code === 'CAP_TODO';
  const verdictText = onlyTodoCap ? 'CAUTION — work hasn\u2019t started' : style.text;

  // Null guards: never render "KAN-4 · · To Do" — drop empty segments.
  const subtitle = [result.key, result.summary, result.status].filter(Boolean).join(' · ');

  return (
    <Stack space="space.200">
      <Heading size="medium">ShipGuard — Ship Score {result.score}/100</Heading>
      {subtitle && <Text>{subtitle}</Text>}
      <Lozenge appearance={style.appearance}>{result.verdict}</Lozenge>
      <Text>{verdictText}</Text>
      {result.confidence && <Text>Confidence: {result.confidence}.</Text>}

      {reasons.length > 0 && (
        <DynamicTable
          head={{ cells: [{ key: 'reason', content: 'Why', isSortable: false }] }}
          rows={reasons.map((d, i) => ({
            key: `reason-${i}`,
            cells: [{ key: `reason-${i}`, content: reasonText(d) }],
          }))}
        />
      )}

      {result.notes && result.notes.length > 0 && (
        <SectionMessage title="Incomplete data" appearance="warning">
          <Text>{result.notes.join(' ')}</Text>
        </SectionMessage>
      )}

      <Button onClick={load} isDisabled={loading}>Refresh</Button>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
