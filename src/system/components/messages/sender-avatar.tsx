import clsx from "clsx";
import { getEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";

/** Initials of a sender for the round list avatar: two letters for a name, else the address's first letter. */
export function senderInitials(name: string, email?: string | null): string {
	const clean = name.trim();
	if (clean) {
		const parts = clean.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return `${Array.from(parts[0])[0] ?? ""}${Array.from(parts[parts.length - 1])[0] ?? ""}`.toUpperCase();
		const letters = Array.from(clean);
		return letters.slice(0, 2).join("").toUpperCase();
	}
	const local = (email ?? "").split("@")[0];
	return Array.from(local).slice(0, 2).join("").toUpperCase() || "?";
}

/** One of six soft tints, stable per sender name/address. */
export function senderTint(name: string, email?: string | null): number {
	// Raw headers and bare addresses name the same sender, so the tint uses the address alone.
	const seed = `${name.trim()}|${getEmailAddress(email ?? "").toLowerCase()}`;
	let hash = 0;
	for (let index = 0; index < seed.length; index += 1) {
		hash = (hash * 31 + seed.charCodeAt(index)) | 0;
	}
	return Math.abs(hash) % 6;
}

export function SenderAvatar({
	name,
	email,
	size = 36,
	className,
}: {
	name: string;
	email?: string | null;
	size?: 28 | 32 | 36 | 40;
	className?: string;
}) {
	const fontSize = size === 28 ? 10.5 : size === 32 ? 11.5 : size === 36 ? 12 : 13;
	return (
		<span
			aria-hidden="true"
			className={clsx("inline-grid shrink-0 place-items-center rounded-full font-[650] leading-none tracking-[0.01em] select-none", `avatar-tint-${senderTint(name, email)}`, className)}
			style={{ width: size, height: size, fontSize }}
		>
			{senderInitials(name, email)}
		</span>
	);
}
