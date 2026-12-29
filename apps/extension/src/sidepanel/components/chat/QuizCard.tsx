import React, { useId, useState } from 'react';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { QuizQuestion } from '../../types';

export type QuizGradeResult = {
  verdict: 'correct' | 'partial' | 'incorrect';
  feedback: string;
};

export interface QuizCardProps {
  quiz: QuizQuestion[];
  onGrade: (q: QuizQuestion, answer: string) => Promise<QuizGradeResult>;
}

function verdictTone(v?: string): string {
  if (v === 'correct') return 'text-emerald-700 dark:text-emerald-400';
  if (v === 'incorrect') return 'text-red-700 dark:text-red-400';
  return 'text-amber-800 dark:text-amber-300';
}

function mcqOptionClass(done: boolean, chosen: boolean, isCorrect: boolean): string {
  const showState = done && (chosen || isCorrect);
  if (showState && isCorrect) return 'border-emerald-500/50 bg-emerald-500/10';
  if (showState && chosen) return 'border-red-500/50 bg-red-500/10';
  if (chosen) return 'border-primary/50 bg-primary/5';
  return 'border-border hover:bg-accent/50';
}

export async function gradeQuestion(
  q: QuizQuestion,
  onGrade: QuizCardProps['onGrade']
): Promise<Partial<QuizQuestion>> {
  try {
    const g = await onGrade(q, q.uiAnswer!.trim());
    return { uiGrading: false, uiVerdict: g.verdict, uiFeedback: g.feedback };
  } catch {
    return {
      uiGrading: false,
      uiFeedback: "Couldn't grade that — check your model connection.",
    };
  }
}

const McqOptionRow: React.FC<{
  opt: string;
  optionIdx: number;
  groupName: string;
  done: boolean;
  chosen: boolean;
  isCorrect: boolean;
  onSelect: () => void;
}> = ({ opt, optionIdx, groupName, done, chosen, isCorrect, onSelect }) => {
  const showState = done && (chosen || isCorrect);
  const tone = mcqOptionClass(done, chosen, isCorrect);

  return (
    <label
      key={optionIdx}
      className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition-colors ${tone} ${done ? 'cursor-default' : ''}`}
    >
      <input
        type="radio"
        name={groupName}
        className="mt-0.5"
        disabled={done}
        checked={chosen}
        onChange={onSelect}
      />
      <span className="text-[13px] text-foreground flex-1">{opt}</span>
      {showState && isCorrect && (
        <CheckCircle2 size={14} className="text-emerald-700 dark:text-emerald-400 shrink-0" />
      )}
      {showState && chosen && !isCorrect && (
        <XCircle size={14} className="text-red-700 dark:text-red-400 shrink-0" />
      )}
    </label>
  );
};

const McqQuestionBody: React.FC<{
  q: QuizQuestion;
  groupName: string;
  onSelect: (optIdx: number) => void;
  onSubmit: () => void;
}> = ({ q, groupName, onSelect, onSubmit }) => {
  const done = !!q.uiVerdict;
  return (
    <div className="space-y-1">
      {(q.options || []).map((opt, oi) => (
        <McqOptionRow
          key={oi}
          opt={opt}
          optionIdx={oi}
          groupName={groupName}
          done={done}
          chosen={Number(q.uiAnswer) === oi}
          isCorrect={q.answerIndex === oi}
          onSelect={() => onSelect(oi)}
        />
      ))}
      {!done ? (
        <button
          type="button"
          onClick={onSubmit}
          disabled={q.uiAnswer == null}
          className="mt-1 text-[11px] font-medium px-2.5 py-1 rounded-full bg-primary text-primary-foreground disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Check
        </button>
      ) : q.explanation ? (
        <p className="mt-1 text-[12px] text-muted-foreground">{q.explanation}</p>
      ) : null}
    </div>
  );
};

const OpenQuestionVerdict: React.FC<{ q: QuizQuestion }> = ({ q }) => {
  const showModelAnswer = (q.uiVerdict === 'revealed' || q.uiVerdict === 'incorrect') && !!q.modelAnswer;
  return (
    <div className="text-[12px]">
      <span className={`font-semibold capitalize ${verdictTone(q.uiVerdict)}`}>
        {q.uiVerdict === 'revealed' ? 'Answer' : q.uiVerdict}
      </span>
      {q.uiFeedback && <span className="text-muted-foreground"> — {q.uiFeedback}</span>}
      {showModelAnswer && (
        <p className="mt-1 text-muted-foreground">
          <span className="font-medium text-foreground">Model answer:</span> {q.modelAnswer}
        </p>
      )}
    </div>
  );
};

const OpenQuestionBody: React.FC<{
  q: QuizQuestion;
  questionIdx: number;
  onChange: (val: string) => void;
  onSubmit: () => void;
  onReveal: () => void;
}> = ({ q, questionIdx, onChange, onSubmit, onReveal }) => {
  const done = !!q.uiVerdict;
  return (
    <div className="space-y-1.5">
      <textarea
        value={q.uiAnswer || ''}
        disabled={done || q.uiGrading}
        onChange={e => onChange(e.target.value)}
        placeholder="Type your answer…"
        aria-label={`Answer for question ${questionIdx + 1}`}
        rows={2}
        className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-70"
      />
      {!done && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSubmit}
            disabled={!q.uiAnswer?.trim() || q.uiGrading}
            className="text-[11px] font-medium px-2.5 py-1 rounded-full bg-primary text-primary-foreground disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
          >
            {q.uiGrading && <Loader2 size={11} className="animate-spin motion-reduce:animate-none" />}
            {q.uiGrading ? 'Checking…' : 'Check answer'}
          </button>
          <button
            type="button"
            onClick={onReveal}
            disabled={q.uiGrading}
            className="text-[11px] font-medium px-2.5 py-1 rounded-full border border-border text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Reveal answer
          </button>
        </div>
      )}
      {!done && q.uiFeedback && (
        <p role="alert" className="text-[12px] text-amber-800 dark:text-amber-300">
          {q.uiFeedback}
        </p>
      )}
      {done && <OpenQuestionVerdict q={q} />}
    </div>
  );
};

/** Interactive retrieval-practice quiz card under a /teach lesson. */
export const QuizCard: React.FC<QuizCardProps> = ({ quiz, onGrade }) => {
  const cardId = useId();
  const [state, setState] = useState<QuizQuestion[]>(() => quiz.map(q => ({ ...q })));
  const patch = (i: number, upd: Partial<QuizQuestion>) =>
    setState(prev => prev.map((q, j) => (j === i ? { ...q, ...upd } : q)));

  const answered = state.filter(q => q.uiVerdict).length;

  const submitMcq = (i: number) => {
    const q = state[i];
    const chosen = Number(q.uiAnswer);
    if (Number.isInteger(chosen)) {
      patch(i, { uiVerdict: chosen === q.answerIndex ? 'correct' : 'incorrect' });
    }
  };

  const submitOpen = async (i: number) => {
    const q = state[i];
    if (!q.uiAnswer?.trim() || q.uiGrading || q.uiVerdict) return;
    patch(i, { uiGrading: true, uiFeedback: undefined });
    const result = await gradeQuestion(q, onGrade);
    setState(prev =>
      prev.map((item, j) => (j === i && !item.uiVerdict ? { ...item, ...result } : item))
    );
  };

  return (
    <div className="mt-3 rounded-xl border border-border bg-card/60 p-3">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[11px] font-semibold text-foreground">Check yourself</span>
        <span className="text-[10px] text-muted-foreground">{answered}/{state.length} answered</span>
      </div>
      <ol className="space-y-3">
        {state.map((q, i) => (
          <li key={i} className="text-sm">
            <div className="font-medium text-foreground mb-1.5">{i + 1}. {q.prompt}</div>
            {q.type === 'mcq' ? (
              <McqQuestionBody
                q={q}
                groupName={`${cardId}-q${i}`}
                onSelect={oi => patch(i, { uiAnswer: String(oi) })}
                onSubmit={() => submitMcq(i)}
              />
            ) : (
              <OpenQuestionBody
                q={q}
                questionIdx={i}
                onChange={val => patch(i, { uiAnswer: val })}
                onSubmit={() => submitOpen(i)}
                onReveal={() => patch(i, { uiVerdict: 'revealed', uiFeedback: undefined, uiGrading: false })}
              />
            )}
          </li>
        ))}
      </ol>
    </div>
  );
};
