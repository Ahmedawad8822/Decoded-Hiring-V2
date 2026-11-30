import { z } from "zod";

import { actorIdFromSession, recordAdminAudit } from "@/features/audit/service";

import { createOffer, updateOffer } from "@/features/offers/service";
import { createOfferSchema, updateOfferSchema } from "@/features/offers/types";
import {
  approveBooking,
  cancelBooking,
  completeBooking,
  createAvailabilityWindow,
  createAvailabilityWindowSchema,
  createBookingType,
  createBookingTypeSchema,
  declineBooking,
  updateBookingType,
  updateBookingTypeSchema,
} from "@/features/scheduling";
import { deleteAvailabilityWindow } from "@/features/scheduling/policy";
import { AppError } from "@/lib/errors";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { SchedulingDomainError } from "@/features/scheduling/errors";
import {
  CommerceDomainError,
  manualPaymentSchema,
  recordManualPaymentForAdmin,
} from "@/features/commerce";

export type CommerceAdminGuard = () => Promise<unknown>;

type AdminOperationDependencies = {
  approveBooking: typeof approveBooking;
  declineBooking: typeof declineBooking;
  cancelBooking: typeof cancelBooking;
  completeBooking: typeof completeBooking;
  recordManualPayment: typeof recordManualPaymentForAdmin;
};

const productionDependencies: AdminOperationDependencies = {
  approveBooking,
  declineBooking,
  cancelBooking,
  completeBooking,
  recordManualPayment: recordManualPaymentForAdmin,
};

// Domain errors carry machine codes plus safe public messages (they are
// written for the operator). Re-throw them as AppError so toActionResult
// returns the message verbatim instead of hiding it behind the fallback.
function asPublicError(error: unknown): unknown {
  if (
    error instanceof SchedulingDomainError ||
    error instanceof CommerceDomainError
  ) {
    return new AppError("invalid", error.message);
  }
  return error;
}

function withDomainMapping<T>(run: () => Promise<T>): () => Promise<T> {
  return async () => {
    try {
      return await run();
    } catch (error: unknown) {
      throw asPublicError(error);
    }
  };
}

const bookingDecisionActionSchema = z.object({
  action: z.enum(["approve", "decline", "cancel", "complete"]),
  bookingId: z.string().trim().min(1),
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(3).max(2000).optional().nullable(),
});

const manualPaymentActionSchema = manualPaymentSchema
  .omit({ now: true })
  .extend({
    orderId: z.string().trim().min(1),
    expectedVersion: z.number().int().positive(),
    note: z
      .string()
      .trim()
      .min(5, "Add a payment reference or evidence note.")
      .max(2000),
  });

export function createCommerceAdminOperations(
  guard: CommerceAdminGuard,
  clock: () => Date = () => new Date(),
  dependencies: AdminOperationDependencies = productionDependencies,
) {
  return {
    async createOffer(
      input: unknown,
    ): Promise<ActionResult<{ id: string }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const parsed = createOfferSchema.parse(input);
          // Atomic: the audit row commits in the same D1 batch as the insert.
          const created = await createOffer(parsed, actorId ? { actorId } : undefined);
          return { id: created.id };
        }),
        "Failed to create Offer.",
      );
    },

    async updateOffer(
      input: unknown,
    ): Promise<ActionResult<{ id: string }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const parsed = updateOfferSchema.parse(input);
          // Atomic: the audit row commits in the same D1 batch as the update.
          const updated = await updateOffer(parsed, actorId ? { actorId } : undefined);
          return { id: updated.id };
        }),
        "Failed to update Offer.",
      );
    },

    async createBookingType(
      input: unknown,
    ): Promise<ActionResult<{ id: string }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const parsed = createBookingTypeSchema.parse(input);
          const created = await createBookingType(parsed);
          if (actorId) {
            await recordAdminAudit({ actorId, action: "booking_type.create", entityType: "booking_type", entityId: created.id, details: { slug: created.slug, accessMode: created.accessMode, confirmationPolicy: created.confirmationPolicy, active: created.active } });
          }
          return { id: created.id };
        }),
        "Failed to create booking type.",
      );
    },

    async updateBookingType(
      input: unknown,
    ): Promise<ActionResult<{ id: string }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const parsed = updateBookingTypeSchema.parse(input);
          const updated = await updateBookingType(parsed);
          if (actorId) {
            await recordAdminAudit({ actorId, action: "booking_type.update", entityType: "booking_type", entityId: updated.id, details: { slug: updated.slug, accessMode: updated.accessMode, confirmationPolicy: updated.confirmationPolicy, active: updated.active } });
          }
          return { id: updated.id };
        }),
        "Failed to update booking type.",
      );
    },

    async createAvailabilityWindow(
      input: unknown,
    ): Promise<ActionResult<{ id: string }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const parsed = createAvailabilityWindowSchema.parse(input);
          const created = await createAvailabilityWindow(parsed);
          if (actorId) {
            await recordAdminAudit({ actorId, action: "availability_window.create", entityType: "availability_window", entityId: created.id, details: { bookingTypeId: created.bookingTypeId, weekday: created.weekday, startMinute: created.startMinute, endMinute: created.endMinute } });
          }
          return { id: created.id };
        }),
        "Failed to create availability window.",
      );
    },

    async deleteAvailabilityWindow(
      id: unknown,
    ): Promise<ActionResult<{ deleted: boolean }>> {
      return toActionResult(
        withDomainMapping(async () => {
          const actorId = actorIdFromSession(await guard());
          const safeId = z.string().trim().min(1).parse(id);
          const deleted = await deleteAvailabilityWindow(safeId);
          if (actorId) {
            await recordAdminAudit({ actorId, action: "availability_window.delete", entityType: "availability_window", entityId: safeId, details: { deleted } });
          }
          return { deleted };
        }),
        "Failed to remove availability window.",
      );
    },

    async bookingDecision(
      input: unknown,
    ): Promise<
      ActionResult<{ id: string; status: string }>
    > {
      return toActionResult(
        withDomainMapping(async () => {
          await guard();
          const parsed = bookingDecisionActionSchema.parse(input);
          if (
            (parsed.action === "decline" || parsed.action === "cancel") &&
            !parsed.reason
          ) {
            throw new AppError(
              "invalid",
              "Add a reason before declining or cancelling a booking.",
            );
          }

          const now = clock();
          const booking =
            parsed.action === "approve"
              ? await dependencies.approveBooking({
                  bookingId: parsed.bookingId,
                  expectedVersion: parsed.expectedVersion,
                  now,
                })
              : parsed.action === "decline"
                ? await dependencies.declineBooking({
                    bookingId: parsed.bookingId,
                    expectedVersion: parsed.expectedVersion,
                    reason: parsed.reason ?? null,
                    now,
                  })
                : parsed.action === "cancel"
                  ? await dependencies.cancelBooking({
                      bookingId: parsed.bookingId,
                      expectedVersion: parsed.expectedVersion,
                      reason: parsed.reason ?? null,
                      now,
                    })
                  : await dependencies.completeBooking({
                      bookingId: parsed.bookingId,
                      expectedVersion: parsed.expectedVersion,
                      now,
                    });

          return { id: booking.id, status: booking.status };
        }),
        "Failed to update booking.",
      );
    },

    async recordManualPayment(
      input: unknown,
    ): Promise<
      ActionResult<{ id: string; status: string }>
    > {
      return toActionResult(
        withDomainMapping(async () => {
          await guard();
          const parsed = manualPaymentActionSchema.parse(input);
          const order = await dependencies.recordManualPayment({
            ...parsed,
            now: clock(),
          });
          return { id: order.id, status: order.status };
        }),
        "Failed to record manual payment.",
      );
    },
  };
}
