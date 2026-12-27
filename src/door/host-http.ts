// How the door pays hosts and calls them. The code is in pay/: payer.ts signs, tick.ts makes the calls.
export {
  CapitalCapError, channelSalt, DepositPendingError, DepositTimeoutError, DOOR_MAX_TIMEOUT_SECONDS, DOOR_NETWORK, doorPayer, MAX_WITHDRAW_DELAY_SECONDS,
  NotCheckedError, paysOnly, PENDING_CHECK_MS, TickAlreadyPaidError, UnexpectedPaymentError, VoucherKeptError,
} from './pay/payer.js';
export type { DepositFor, DepositRuling, DoorPayer, ReadContract, TickCall } from './pay/payer.js';
export { DEPOSIT_TICK_TIMEOUT_MS, HOST_TIMEOUT_MS, httpHostApi, MAX_OUTPUT_PARTS, settleReasonOfAnswer } from './pay/tick.js';
