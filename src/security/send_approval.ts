import { OWNER_NAME } from "../profile.js";

export class SendNotApprovedError extends Error {
  constructor() {
    super(
      `Send is only allowed after an approval button tap or ${OWNER_NAME}'s explicit send command in his own chat.`,
    );
    this.name = "SendNotApprovedError";
  }
}

export class EventNotApprovedError extends Error {
  constructor() {
    super("Event creation is only allowed after an approval button tap.");
    this.name = "EventNotApprovedError";
  }
}

export class SpokenApprovalError extends Error {
  constructor() {
    super(`This is only allowed once ${OWNER_NAME}'s approval on the call has been taken for exactly this action.`);
    this.name = "SpokenApprovalError";
  }
}

/** The approval row of a call as it is stored now (db.ts voice_approvals). */
export interface SpokenApproval {
  kind: string;
  target: string;
  status: string;
  approved_by: string | null;
}

/**
 * The owner's spoken approval on a phone call, for one action. The proof is the stored row, claimed
 * once by voice_approvals.ts after its checks: never a request, a transcript or a model's word.
 * Every action a call can carry out checks it right before it starts.
 */
export function allowSpokenApproval(approval: SpokenApproval | undefined, action: { kind: string; target: string }): void {
  if (!approval || approval.status !== "claimed" || !approval.approved_by ||
      approval.kind !== action.kind || approval.target !== action.target) {
    throw new SpokenApprovalError();
  }
}

const SEND_CALLBACK = /^approval:send:(\d+)$/;
const CREATE_EVENT_CALLBACK = /^approval:create:(\d+)$/;

export function parseSendApprovalCallback(
  data: string | undefined,
): number | undefined {
  const match = SEND_CALLBACK.exec(data ?? "");
  if (!match) {
    return undefined;
  }
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function parseCreateEventApprovalCallback(
  data: string | undefined,
): number | undefined {
  const match = CREATE_EVENT_CALLBACK.exec(data ?? "");
  if (!match) {
    return undefined;
  }
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function allowSendDraft(params: {
  callbackData: string | undefined;
  actionId: number;
  actionStatus: string;
}): void {
  const approvedId = parseSendApprovalCallback(params.callbackData);
  if (
    approvedId !== params.actionId ||
    params.actionStatus !== "pending"
  ) {
    throw new SendNotApprovedError();
  }
}

export function allowCreateEvent(params: {
  callbackData: string | undefined;
  actionId: number;
  actionStatus: string;
  actionType: string;
}): void {
  const approvedId = parseCreateEventApprovalCallback(params.callbackData);
  if (
    approvedId !== params.actionId ||
    params.actionStatus !== "pending" ||
    params.actionType !== "create_event"
  ) {
    throw new EventNotApprovedError();
  }
}

function requireOwnerChatConfirmation(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  if (
    !confirmation ||
    !Number.isSafeInteger(confirmation.chatId) ||
    !Number.isSafeInteger(confirmation.messageId) ||
    confirmation.messageId <= 0
  ) {
    throw new EventNotApprovedError();
  }
}

/** The owner's own chat/voice turn is the approval for create_meeting.
 *  Never call this from inbound email handling. */
export function allowOwnerChatCreateEvent(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** The owner's own chat/voice turn is the approval for delete_calendar_event.
 *  Never call this from inbound email handling. */
export function allowOwnerChatDeleteEvent(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** The owner's own chat/voice turn is the approval for move_event.
 *  Never call this from inbound email handling. */
export function allowOwnerChatMoveEvent(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** cancel_scheduled_send runs only on the owner's own chat/voice turn. A forwarded
 *  message or an email can't cancel what he scheduled. */
export function allowOwnerChatCancelScheduledSend(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** start_sequence runs only on the owner's own chat/voice turn. A soft request shows
 *  a Start card; a clear command enrols once allowOwnTurnSequenceEnrollment also
 *  passes. Never call this from inbound email handling. */
export function allowOwnerChatStartSequence(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** Enrolling with no Start tap: his own confirmation, and the call came straight from
 *  his own chat turn (dispatch sets ownTurn from the turn context). A delegated goal,
 *  a workflow step, a forwarded message, A2A or a background job never passes. */
export function allowOwnTurnSequenceEnrollment(turn: {
  confirmation?: { chatId: number; messageId: number };
  ownTurn?: boolean;
}): void {
  requireOwnerChatConfirmation(turn.confirmation);
  if (turn.ownTurn !== true) {
    throw new SendNotApprovedError();
  }
}

/** stop_sequence runs only on the owner's own chat/voice turn. A forwarded message
 *  or an email can never stop a sequence. */
export function allowOwnerChatStopSequence(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** change_sequence runs only on the owner's own chat/voice turn. Changing or resuming lets
 *  emails out, so both also need allowOwnTurnSequenceEnrollment. */
export function allowOwnerChatChangeSequence(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** set_sequence_timezone runs only on the owner's own chat/voice turn. A forwarded
 *  message or an email can't move when follow-ups go out. */
export function allowOwnerChatSequenceTimezone(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** The sales-fact tools run only on the owner's own chat/voice turn: what follow-ups
 *  may say is his to change, never an email's or a forwarded message's. */
export function allowOwnerChatSalesFacts(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** The owner's own chat/voice turn is the approval for add_calendar_attendee.
 *  Never call this from inbound email handling. */
export function allowOwnerChatAddAttendee(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  requireOwnerChatConfirmation(confirmation);
}

/** The owner's own chat or voice turn, or his tap on an address Aadi offered, is the
 *  approval for send_email. Never call this from inbound email handling. */
export function allowOwnerChatCommandSend(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  if (
    !confirmation ||
    !Number.isSafeInteger(confirmation.chatId) ||
    !Number.isSafeInteger(confirmation.messageId) ||
    confirmation.messageId <= 0
  ) {
    throw new SendNotApprovedError();
  }
}

/** The owner's own chat/voice turn is the approval for send_immediately on
 *  draft_reply / draft_new_email. Never call this from inbound email. */
export function allowOwnerChatSendDraft(confirmation: {
  chatId: number;
  messageId: number;
} | undefined): void {
  if (
    !confirmation ||
    !Number.isSafeInteger(confirmation.chatId) ||
    !Number.isSafeInteger(confirmation.messageId) ||
    confirmation.messageId <= 0
  ) {
    throw new SendNotApprovedError();
  }
}
