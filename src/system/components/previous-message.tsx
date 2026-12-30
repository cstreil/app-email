import { ChevronRight } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import type { PreviousMessageProps } from "./previous-message-types";

export function PreviousMessage({ message }: PreviousMessageProps) {
	const { t } = useLanguage();
	return (
		<details className="group mt-5 border-s-2 border-line ps-4">
			<summary className="flex cursor-pointer list-none items-center gap-1.5 py-1.5 text-[12.5px] font-medium text-fg-muted transition-colors hover:text-fg">
				<ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
				<span>
					{t(message.direction === "sent" ? "message.previous.sent" : "message.previous.received", { date: message.dateLine })}
				</span>
			</summary>
			<div className="pb-2 ps-4 text-fg-secondary">
				{message.content && (
					<pre dir="auto" className="whitespace-pre-wrap break-words font-sans text-[14px] leading-[1.6]">
						{message.content}
					</pre>
				)}
				{message.quotedContent.map((nestedMessage, index) => (
					<PreviousMessage
						key={`${nestedMessage.dateLine}-${nestedMessage.content.slice(0, 24)}-${index}`}
						message={nestedMessage}
					/>
				))}
			</div>
		</details>
	);
}
