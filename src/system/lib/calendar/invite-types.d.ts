import type { InviteResponse } from "@mailflare/plugin-sdk/host/lib/calendar/invite";

export type { InviteResponse };

/** The invitation fields the message card renders. */
export type InviteView = {
	title: string;
	description: string;
	location: string;
	startsAt: string;
	endsAt: string;
	allDay: boolean;
	organizer: string | null;
	/** The CN name of the organizer when the invitation names one. */
	organizerName?: string | null;
	method: string;
	/** Set when this invitation is about one occurrence of a recurring series. */
	recurrenceId?: string | null;
	attendees?: { email: string; status: string }[];
};

/** A message's invitation plus the calendar state for the current user. */
export type InviteCardData = {
	invite: InviteView;
	eventId: string | null;
	response: InviteResponse | null;
	canRespond?: boolean;
	/** When the answer last changed, from the calendar row; absent for unanswered or declined answers. */
	answeredAt?: string | null;
	/** Set when Apple did not confirm the stored answer; the card keeps showing the calm notice until confirmed. */
	icloudReply?: "unconfirmed";
	/** Set when the unconfirmed answer was a counter proposal; no simple retry or Apple link applies. */
	icloudCounter?: boolean;
	/** Apple's own page link for the stored answer when the invitation mail has a valid link. */
	appleLink?: string;
};
