import {
  getQuestionAnswerText,
  type userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import type { EnvironmentId, UserInputAttachmentAnswerPayload } from "@t3tools/contracts";

import { useAssetUrls } from "../../assets/assetUrls";

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** An answered question request: each question, its answer and its files. */
export function QuestionAnswerHistory({
  environmentId,
  answer,
  questions,
}: {
  environmentId: EnvironmentId;
  answer: UserInputAttachmentAnswerPayload;
  questions: ReturnType<typeof userInputRequestQuestions>;
}) {
  const attachments = Object.values(answer.attachmentsByQuestionId).flat();
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(environmentId, resources);
  return (
    <div className="ms-7 mt-2 space-y-2" onClick={stopRowToggle}>
      {[
        ...new Set([
          ...Object.keys(answer.questionTextById ?? {}),
          ...Object.keys(answer.answers),
          ...Object.keys(answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const answerText = getQuestionAnswerText(
          answer.answers[questionId],
          questions?.find((question) => question.id === questionId),
        );
        return (
          <div key={questionId} className="space-y-1">
            {answer.questionTextById?.[questionId] ? (
              <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                {answer.questionTextById[questionId]}
              </p>
            ) : null}
            {answerText ? (
              <p className="ms-3 whitespace-pre-wrap text-sm text-muted-foreground">{answerText}</p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {(answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => {
                const url = urls[attachments.indexOf(attachment)];
                return (
                  <a
                    key={attachment.id}
                    href={url ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm underline"
                  >
                    {attachment.type === "image" && url ? (
                      <img
                        src={url}
                        alt={attachment.name}
                        className="h-20 max-w-32 rounded object-contain"
                      />
                    ) : (
                      attachment.name
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
