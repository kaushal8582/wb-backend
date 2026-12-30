/**
 * Resolve which WhatsApp sender phone number to use for a tenant.
 * Checks tenant.whatsapp.phoneNumbers first, falling back to legacy tenant.whatsapp.phoneNumberId.
 */
export function resolveTenantSender(tenant, requestedPhoneNumberId) {
  const list = Array.isArray(tenant?.whatsapp?.phoneNumbers)
    ? tenant.whatsapp.phoneNumbers
    : [];
  const legacyId = tenant?.whatsapp?.phoneNumberId || '';

  if (requestedPhoneNumberId) {
    const targetId = String(requestedPhoneNumberId).trim();
    const match = list.find((item) => item.phoneNumberId === targetId);
    if (match) {
      return {
        phoneNumberId: match.phoneNumberId,
        displayPhoneNumber: match.displayPhoneNumber,
        label: match.label || 'Primary',
      };
    }

    if (legacyId && legacyId === targetId) {
      return {
        phoneNumberId: legacyId,
        displayPhoneNumber: legacyId,
        label: 'Primary',
      };
    }

    const err = new Error(
      `Sender phoneNumberId "${targetId}" does not belong to this workspace`
    );
    err.status = 400;
    throw err;
  }

  const defaultEntry = list.find((item) => item.isDefault) || list[0];
  if (defaultEntry) {
    return {
      phoneNumberId: defaultEntry.phoneNumberId,
      displayPhoneNumber: defaultEntry.displayPhoneNumber,
      label: defaultEntry.label || 'Primary',
    };
  }

  if (legacyId) {
    return {
      phoneNumberId: legacyId,
      displayPhoneNumber: legacyId,
      label: 'Primary',
    };
  }

  const err = new Error(
    'No WhatsApp sender phone number is configured for this workspace'
  );
  err.status = 400;
  throw err;
}
