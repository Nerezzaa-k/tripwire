import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DatePicker,
  EmptyState,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { isValidDate } from '../rules.js';

const OPTIONS = [
  { label: 'Ticket is done by a date', value: 'done-by' },
  { label: 'Ticket is not cancelled', value: 'not-cancelled' },
  { label: 'Ticket due date is no later than', value: 'due-not-after' },
  { label: 'Ticket keeps the same owner', value: 'same-owner' },
];

const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;

function getConditionBadge(status) {
  switch (status) {
    case 'broken':
      return { appearance: 'removed', label: 'Broken' };
    case 'accepted':
      return { appearance: 'moved', label: 'Accepted' };
    case 'unavailable':
      return { appearance: 'inprogress', label: 'Unavailable' };
    case 'migration-review':
      return { appearance: 'moved', label: 'Migration review' };
    case 'restricted':
      return { appearance: 'default', label: 'Restricted' };
    default:
      return { appearance: 'success', label: 'Holds' };
  }
}

function getHeaderStatus(list) {
  if (list.length === 0) return { appearance: 'default', label: 'No conditions' };
  const broken = list.filter((c) => c.status === 'broken').length;
  if (broken > 0) return { appearance: 'removed', label: `${broken} broken` };
  const review = list.filter((c) => c.status === 'migration-review').length;
  if (review > 0) return { appearance: 'moved', label: `${review} need review` };
  const unavailable = list.filter((c) => c.status === 'unavailable').length;
  if (unavailable > 0) return { appearance: 'inprogress', label: `${unavailable} unavailable` };
  const restricted = list.filter((c) => c.status === 'restricted').length;
  if (restricted > 0) return { appearance: 'default', label: `${restricted} restricted` };
  const accepted = list.filter((c) => c.status === 'accepted').length;
  if (accepted > 0) return { appearance: 'moved', label: `${accepted} accepted` };
  return { appearance: 'success', label: 'All conditions hold' };
}

const App = () => {
  const [conditions, setConditions] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const [option, setOption] = useState(null);
  const [target, setTarget] = useState('');
  const [date, setDate] = useState('');
  const [formErrors, setFormErrors] = useState({});

  const call = async (name, payload, successMessage = '') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await invoke(name, payload);
      if (res?.error) {
        setError(res.error);
        return false;
      }
      setConditions(res?.conditions || []);
      if (successMessage) setNotice(successMessage);
      return true;
    } catch (e) {
      setError(e?.message || 'Unable to reach Tripwire backend.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    call('list');
  }, []);

  if (!conditions && !error) {
    return (
      <Box padding="space.200">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text>Loading Tripwire conditions...</Text>
        </Inline>
      </Box>
    );
  }

  // Dedicated initial-load error state so we don't show EmptyState simultaneously.
  if (!conditions && error) {
    return (
      <Stack space="space.150">
        <SectionMessage appearance="error" title="Could not load Tripwire">
          <Text>{error}</Text>
        </SectionMessage>
        <Button isDisabled={busy} onClick={() => call('list')}>
          Retry
        </Button>
      </Stack>
    );
  }

  const list = conditions || [];
  const brokenCount = list.filter((c) => c.status === 'broken').length;
  const acceptedCount = list.filter((c) => c.status === 'accepted').length;
  const headerStatus = getHeaderStatus(list);
  const needsDate = Boolean(
    option && (option.value === 'done-by' || option.value === 'due-not-after'),
  );

  const handleAdd = async () => {
    const nextErrors = {};
    const trimmedTarget = target.trim().toUpperCase();
    const trimmedDate = String(date || '').trim();

    if (!option?.value) {
      nextErrors.option = 'Select a condition type.';
    }
    if (!TICKET_KEY_PATTERN.test(trimmedTarget)) {
      nextErrors.target = 'Enter a valid Jira ticket key (for example, KAN-2).';
    }
    if (needsDate && !isValidDate(trimmedDate)) {
      nextErrors.date = 'Select a valid date.';
    }

    setFormErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const ok = await call(
      'add',
      {
        type: option.value,
        target: trimmedTarget,
        date: needsDate ? trimmedDate : '',
      },
      `Added condition for ${trimmedTarget}.`,
    );

    if (ok) {
      setTarget('');
      setDate('');
      setFormErrors({});
    }
  };

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h2">Decision Tripwires</Heading>
        <Lozenge appearance={headerStatus.appearance}>{headerStatus.label}</Lozenge>
      </Inline>

      {error ? (
        <SectionMessage appearance="error" title="Action failed">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}

      {notice && !error ? (
        <SectionMessage appearance="information">
          <Text>{notice}</Text>
        </SectionMessage>
      ) : null}

      {brokenCount > 0 ? (
        <SectionMessage appearance="warning" title="This decision may no longer be safe">
          <Text>
            {brokenCount} condition(s) broke. Review what changed below, then keep or revisit the
            decision.
          </Text>
        </SectionMessage>
      ) : null}

      {brokenCount === 0 && acceptedCount > 0 ? (
        <SectionMessage appearance="information" title="Accepted condition changes">
          <Text>
            {acceptedCount} broken condition(s) were explicitly accepted by the team and remain under
            watch.
          </Text>
        </SectionMessage>
      ) : null}

      {list.length === 0 ? (
        <EmptyState
          header="No tripwires yet"
          description="Add a condition below to watch a linked Jira ticket. Tripwire will alert you if that assumption breaks."
        />
      ) : (
        <Stack space="space.100">
            {list.map((c, index) => {
            const badge = getConditionBadge(c.status);
            return (
              <Box
                key={c.id || 'restricted-' + index}
                padding="space.150"
                backgroundColor="color.background.neutral.subtle"
              >
                <Stack space="space.100">
                  <Inline spread="space-between" alignBlock="center">
                    <Inline space="space.100" alignBlock="center">
                      <Lozenge appearance={badge.appearance}>{badge.label}</Lozenge>
                      <Strong>{c.text}</Strong>
                    </Inline>
                    <Inline space="space.100">
                      {(c.status === 'broken' || c.status === 'migration-review') && c.occurrenceId && !c.restricted ? (
                        <Button
                          isDisabled={busy}
                          onClick={() =>
                            call(
                              'keep',
                              { id: c.id, occurrenceId: c.occurrenceId },
                              `Accepted current state for ${c.key}.`,
                            )
                          }
                        >
                          Keep decision anyway
                        </Button>
                      ) : null}
                      {!c.restricted ? <Button
                        appearance="subtle"
                        isDisabled={busy}
                        onClick={() =>
                          call(
                            'remove',
                            { id: c.id },
                            `Removed condition for ${c.key}.`,
                          )
                        }
                      >
                        Remove
                      </Button> : null}
                    </Inline>
                  </Inline>

                  {c.deliveryReview ? <Text>Comment delivery is uncertain. Check Jira comments before following up.</Text> : null}
                  {c.failureMessage ? (
                    <Stack space="space.050">
                      <Text>
                        {c.status === 'accepted' ? 'Accepted change: ' : 'What changed: '}
                        {c.failureMessage}
                      </Text>
                      {c.detectedAt ? <Text>Detected: {c.detectedAt}</Text> : null}
                      {c.acceptedAt ? <Text>Accepted: {c.acceptedAt}</Text> : null}
                    </Stack>
                  ) : null}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}

      <Box padding="space.150" backgroundColor="color.background.neutral.subtle">
        <Stack space="space.150">
          <Heading as="h3">Add a condition</Heading>

          <Stack space="space.050">
            <Label labelFor="tripwire-type">Condition</Label>
            <Select
              inputId="tripwire-type"
              options={OPTIONS}
              value={option}
              onChange={(val) => {
                setOption(val);
                setFormErrors((prev) => ({ ...prev, option: '' }));
              }}
            />
            {formErrors.option ? <ErrorMessage>{formErrors.option}</ErrorMessage> : null}
          </Stack>

          <Stack space="space.050">
            <Label labelFor="tripwire-target">Linked ticket key</Label>
            <Textfield
              id="tripwire-target"
              placeholder="KAN-2"
              value={target}
              onChange={(e) => {
                setTarget(e.target.value);
                setFormErrors((prev) => ({ ...prev, target: '' }));
              }}
            />
            <HelperMessage>Enter the Jira issue key this decision depends on (e.g. KAN-2).</HelperMessage>
            {formErrors.target ? <ErrorMessage>{formErrors.target}</ErrorMessage> : null}
          </Stack>

          {needsDate ? (
            <Stack space="space.050">
              <Label labelFor="tripwire-date">Target date</Label>
              <DatePicker
                id="tripwire-date"
                value={date}
                onChange={(val) => {
                  setDate(val);
                  setFormErrors((prev) => ({ ...prev, date: '' }));
                }}
              />
              {formErrors.date ? <ErrorMessage>{formErrors.date}</ErrorMessage> : null}
            </Stack>
          ) : null}

          <Inline space="space.100">
            <Button appearance="primary" isDisabled={busy} onClick={handleAdd}>
              Add condition
            </Button>
            <Button
              isDisabled={busy || list.length === 0}
              onClick={() => call('recheck', undefined, 'Conditions re-evaluated.')}
            >
              Check now
            </Button>
          </Inline>
        </Stack>
      </Box>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
