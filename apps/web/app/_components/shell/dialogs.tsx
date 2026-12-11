'use client';

// Shell dialogs loaded on first use (app-frame.tsx): the palette (cmdk), the new-task form (date picker,
// combobox) and the shortcut help stay out of every page's first load.

import {
  Alert,
  Button,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandLoading,
  Combobox,
  DatePicker,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Kbd,
  ModuleIcon,
  Select,
  useToast,
} from '@flexa/ui';
import { Briefcase, Building2, CheckSquare, Clock, Home, Keyboard, LifeBuoy, Moon, Plus, Search, Sparkles, UserRound, UserPlus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../../../lib/api';
import { useApp } from '../../../lib/app-context';
import { messageForCode } from '../../../lib/errors';
import { endOfDayIso } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useSetUiPreference } from '../../../lib/config';
import { usePreferences } from '../../../lib/preferences';
import { recordPath } from '../../../lib/notifications';
import { REPEATS, type Repeat } from '../../../lib/recurrence';
import { readRecent, type RecentItem } from '../../../lib/recent';
import { useGlobalSearch } from '../../../lib/search';
import { useCreateTask, useDirectorySearch } from '../../../lib/tasks';
import { Highlighted } from '../highlighted';
import { menuLabel } from './sidebar';
import { useShell } from './shell-context';

/** Offline / reconnecting strip (Faz 6 "çevrimdışı/bağlantı kopması göstergesi"). */

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => {
      setV(value);
    }, ms);
    return () => {
      window.clearTimeout(id);
    };
  }, [value, ms]);
  return v;
}

/** Cmd/Ctrl+K: navigation, quick actions, recently viewed and a live task search against the API. */
const TYPE_ICON = { task: CheckSquare, contact: UserRound, account: Building2, lead: UserPlus, opportunity: Briefcase, case: LifeBuoy } as const;

export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, setNewTaskOpen, setHelpOpen } = useShell();
  const { nav, me, can } = useApp();
  const { resolvedTheme } = usePreferences();
  const setUi = useSetUiPreference();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [recent, setRecent] = useState<RecentItem[]>([]);
  const term = useDebounced(query.trim(), 200);
  const tenantId = me.tenant?.id ?? '';

  useEffect(() => {
    if (paletteOpen) setRecent(readRecent(tenantId));
    else setQuery('');
  }, [paletteOpen, tenantId]);

  const hasTasks = nav?.menu.some((m) => m.id === 'tasks') ?? false;
  // AIQ-05: a question for the assistant straight from the palette.
  const hasAssistant = nav?.menu.some((m) => m.id === 'assistant') ?? false;
  // Global search (P11a): every record type the caller may read.
  const search = useGlobalSearch(term, { enabled: paletteOpen, limit: 5 });

  function go(path: string): void {
    setPaletteOpen(false);
    router.push(path);
  }

  return (
    <CommandDialog
      open={paletteOpen}
      onOpenChange={setPaletteOpen}
      title={t('palette.title')}
      placeholder={t('palette.placeholder')}
      value={query}
      onValueChange={setQuery}
      footer={<span>{t('palette.footer')}</span>}
    >
      <CommandEmpty>{search.isFetching ? t('palette.searching') : t('common.noResults')}</CommandEmpty>
      {term.length >= 2 ? (
        <CommandGroup heading={t('palette.results')}>
          {search.isFetching && !search.data ? <CommandLoading>{t('palette.searching')}</CommandLoading> : null}
          {search.data?.data.slice(0, 12).map((hit) => {
            const Icon = TYPE_ICON[hit.type];
            const label = hit.title.map((p) => p.text).join('');
            return (
              <CommandItem key={`${hit.type}:${hit.id}`} value={`${hit.type}:${hit.id} ${label}`} keywords={[query]} icon={<Icon size={16} />}
                hint={<span className="text-xs text-fg-muted">{t(`search.type.${hit.type}`)}</span>} onSelect={() => { go(recordPath(hit.type, hit.id) ?? '/'); }}>
                <Highlighted parts={hit.title} />
              </CommandItem>
            );
          })}
          <CommandItem value={`search-all ${term}`} keywords={[query]} icon={<Search size={16} />} onSelect={() => { go(`/search?q=${encodeURIComponent(term)}`); }}>
            {t('palette.allResults', { q: term })}
          </CommandItem>
          {hasAssistant ? (
            <CommandItem value={`ask-assistant ${term}`} keywords={[query]} icon={<Sparkles size={16} />} onSelect={() => { go(`/ai?ask=${encodeURIComponent(term)}`); }}>
              {t('palette.askAssistant', { q: term })}
            </CommandItem>
          ) : null}
        </CommandGroup>
      ) : null}
      <CommandGroup heading={t('palette.actions')}>
        {hasTasks && can('task.create') ? (
          <CommandItem
            value={t('palette.newTask')}
            icon={<Plus size={16} />}
            hint={<Kbd>C</Kbd>}
            onSelect={() => {
              setPaletteOpen(false);
              setNewTaskOpen(true);
            }}
          >
            {t('palette.newTask')}
          </CommandItem>
        ) : null}
        <CommandItem value={t('palette.toggleTheme')} icon={<Moon size={16} />} onSelect={() => { setUi({ theme: resolvedTheme === 'dark' ? 'light' : 'dark' }); }}>
          {t('palette.toggleTheme')}
        </CommandItem>
        <CommandItem
          value={t('palette.shortcuts')}
          icon={<Keyboard size={16} />}
          hint={<Kbd>?</Kbd>}
          onSelect={() => {
            setPaletteOpen(false);
            setHelpOpen(true);
          }}
        >
          {t('palette.shortcuts')}
        </CommandItem>
      </CommandGroup>
      {recent.length > 0 && term.length < 2 ? (
        <CommandGroup heading={t('palette.recent')}>
          {recent.map((r) => (
            <CommandItem key={r.id} value={`recent:${r.id} ${r.title}`} icon={<Clock size={16} />} onSelect={() => { go(`/tasks/${r.id}`); }}>
              {r.title}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      <CommandGroup heading={t('palette.navigate')}>
        <CommandItem value={t('nav.home')} icon={<Home size={16} />} onSelect={() => { go('/'); }}>
          {t('nav.home')}
        </CommandItem>
        {nav?.menu.map((item) => (
          <CommandItem key={item.id} value={menuLabel(item)} icon={<ModuleIcon name={item.icon} size={16} />} onSelect={() => { go(item.path); }}>
            {menuLabel(item)}
          </CommandItem>
        ))}
      </CommandGroup>
    </CommandDialog>
  );
}

const SHORTCUTS: { keys: string[]; label: Parameters<typeof t>[0] }[] = [
  { keys: ['Ctrl', 'K'], label: 'kbd.palette' },
  { keys: ['/'], label: 'kbd.search' },
  { keys: ['C'], label: 'kbd.newTask' },
  { keys: ['J'], label: 'kbd.next' },
  { keys: ['K'], label: 'kbd.prev' },
  { keys: ['Enter'], label: 'kbd.open' },
  { keys: ['X'], label: 'kbd.select' },
  { keys: ['1', '2', '3'], label: 'kbd.views' },
  { keys: ['?'], label: 'kbd.help' },
];

export function ShortcutHelp() {
  const { helpOpen, setHelpOpen } = useShell();
  return (
    <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
      <DialogContent title={t('kbd.title')} closeLabel={t('common.close')}>
        <dl className="m-0 grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2.5 text-sm">
          {SHORTCUTS.map((s) => (
            <div key={s.label} className="contents">
              <dt className="flex gap-1">
                {s.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </dt>
              <dd className="m-0">{t(s.label)}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}

const PRIORITIES = [0, 1, 2, 3, 4].map((p) => ({ value: String(p), label: t(`tasks.priority.${p as 0 | 1 | 2 | 3 | 4}`) }));

const REPEAT_OPTIONS = ['none', ...REPEATS] as const;

export function NewTaskDialog() {
  const { newTaskOpen, setNewTaskOpen } = useShell();
  const create = useCreateTask();
  const { toast } = useToast();
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('2');
  const [assignee, setAssignee] = useState<string | null>(null);
  const [due, setDue] = useState<string | null>(null);
  const [peopleQuery, setPeopleQuery] = useState('');
  const [repeat, setRepeat] = useState<Repeat | 'none'>('none');
  const [every, setEvery] = useState('1');
  const [until, setUntil] = useState<string | null>(null);
  const [repeatError, setRepeatError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const people = useDirectorySearch(useDebounced(peopleQuery, 200));

  useEffect(() => {
    if (!newTaskOpen) {
      setTitle('');
      setPriority('2');
      setAssignee(null);
      setDue(null);
      setRepeat('none');
      setEvery('1');
      setUntil(null);
      setRepeatError(null);
      setError(null);
    }
  }, [newTaskOpen]);

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (!title.trim()) {
      setError(messageForCode('VALIDATION_FAILED'));
      return;
    }
    setError(null);
    const problem = repeat === 'none' ? null : !due ? t('repeat.dueRequired') : until && until < due ? t('repeat.endBeforeDue') : null;
    setRepeatError(problem);
    if (problem) return;
    const n = Math.min(99, Math.max(1, Math.round(Number(every)) || 1));
    create.mutate(
      {
        title: title.trim(), priority: Number(priority), assigneeUserId: assignee, dueAt: due ? endOfDayIso(due) : null,
        ...(repeat !== 'none' && due ? { repeat: { repeat, every: repeat === 'weekdays' ? 1 : n, until, start: due } } : {}),
      },
      {
        onSuccess: (task) => {
          setNewTaskOpen(false);
          toast({
            title: t('tasks.created'),
            kind: 'success',
            action: {
              label: task.title ?? '',
              onAction: () => {
                router.push(`/tasks/${task.id}`);
              },
            },
          });
        },
        onError: (err) => {
          setError(err instanceof ApiError ? messageForCode(err.code) : t('error.fallback'));
        },
      },
    );
  }

  return (
    <Dialog open={newTaskOpen} onOpenChange={setNewTaskOpen}>
      <DialogContent title={t('tasks.new')} closeLabel={t('common.close')}>
        <form method="post" onSubmit={submit} className="flex flex-col gap-4" noValidate>
          <Field label={t('task.form.title')} error={error}>
            <Input autoFocus value={title} onChange={(e) => { setTitle(e.target.value); }} placeholder={t('task.form.titlePlaceholder')} maxLength={500} required />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('task.form.priority')}>
              <Select value={priority} onValueChange={setPriority} options={PRIORITIES} />
            </Field>
            <Field label={t('task.form.due')}>
              <DatePicker value={due} onChange={setDue} placeholder={t('common.selectDate')} clearLabel={t('common.clearDate')} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('repeat.label')}>
              <Select value={repeat} onValueChange={(v) => { setRepeat(v as Repeat | 'none'); setRepeatError(null); }} options={REPEAT_OPTIONS.map((r) => ({ value: r, label: t(`repeat.${r}`) }))} />
            </Field>
            {repeat !== 'none' && repeat !== 'weekdays' ? (
              <Field label={t(`repeat.interval.${repeat}`)}>
                <Input type="number" min={1} max={99} value={every} onChange={(e) => { setEvery(e.target.value); }} />
              </Field>
            ) : null}
            {repeat !== 'none' ? (
              <Field label={t('repeat.end')}>
                <DatePicker value={until} onChange={setUntil} placeholder={t('common.selectDate')} clearLabel={t('common.clearDate')} />
              </Field>
            ) : null}
          </div>
          {repeatError ? <Alert kind="error">{repeatError}</Alert> : repeat !== 'none' ? <p className="m-0 text-xs text-fg-muted">{t('repeat.hint')}</p> : null}
          <Field label={t('task.form.assignee')}>
            <Combobox
              value={assignee}
              onValueChange={setAssignee}
              onSearch={setPeopleQuery}
              options={(people.data?.data ?? []).map((u) => ({ value: u.id, label: u.displayName }))}
              placeholder={t('common.unassigned')}
              searchPlaceholder={t('task.form.assigneeSearch')}
              emptyText={t('common.noResults')}
            />
          </Field>
          <DialogFooter>
            <Button variant="secondary" onClick={() => { setNewTaskOpen(false); }}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={create.isPending}>
              {t('common.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Global shortcuts that work on every page of the app. */
