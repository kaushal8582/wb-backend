const GRAPH_BASE_URL = 'https://graph.facebook.com';

export function normalizePhone(phone) {
  return String(phone ?? '').replace(/[+\s]/g, '').replace(/\D/g, '');
}

function getGraphVersion(graphVersion) {
  return graphVersion || process.env.WA_GRAPH_VERSION || 'v25.0';
}

function assertCredentials({ accessToken, phoneNumberId, wabaId }) {
  if (!accessToken) {
    const err = new Error('Missing WhatsApp accessToken for tenant');
    err.status = 400;
    throw err;
  }
  if (phoneNumberId !== undefined && !phoneNumberId) {
    const err = new Error('Missing WhatsApp phoneNumberId for tenant');
    err.status = 400;
    throw err;
  }
  if (wabaId !== undefined && !wabaId) {
    const err = new Error('Missing WhatsApp wabaId for tenant');
    err.status = 400;
    throw err;
  }
}

async function parseMetaResponse(response) {
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const metaErr = data?.error || {};
    const err = new Error(
      metaErr.message || `Meta API request failed with status ${response.status}`
    );
    err.status = response.status;
    err.code = metaErr.code != null ? String(metaErr.code) : String(response.status);
    err.reason =
      metaErr.error_data?.details || metaErr.message || metaErr.type || 'Unknown Meta API error';
    err.details = metaErr;
    throw err;
  }

  return data;
}

export async function sendTemplateMessage({
  phoneNumberId,
  accessToken,
  graphVersion,
  to,
  templateName,
  languageCode = 'en',
  parameters = [],
  headerImageUrl,
  headerMediaId,
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const cleanPhone = normalizePhone(to);
  if (!cleanPhone) {
    throw new Error('Recipient phone number is required');
  }

  const components = [];

  if (headerMediaId || headerImageUrl) {
    components.push({
      type: 'header',
      parameters: [
        {
          type: 'image',
          image: headerMediaId
            ? { id: String(headerMediaId) }
            : { link: String(headerImageUrl) },
        },
      ],
    });
  }

  const bodyParameters = parameters.map((param) =>
    typeof param === 'object' && param !== null
      ? param
      : { type: 'text', text: String(param ?? '') }
  );

  if (bodyParameters.length > 0) {
    components.push({
      type: 'body',
      parameters: bodyParameters,
    });
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cleanPhone,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
      ...(components.length > 0 ? { components } : {}),
    },
  };

  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  return parseMetaResponse(response);
}

export async function sendInteractiveButtons({
  phoneNumberId,
  accessToken,
  graphVersion,
  to,
  bodyText,
  buttons = [],
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const cleanPhone = normalizePhone(to);
  if (!cleanPhone) {
    throw new Error('Recipient phone number is required');
  }

  const normalizedButtons = buttons.slice(0, 3).map((btn, idx) => ({
    type: 'reply',
    reply: {
      id: String(btn.id || `BTN_${idx + 1}`).slice(0, 256),
      title: String(btn.title || `Option ${idx + 1}`).trim().slice(0, 20),
    },
  }));

  if (normalizedButtons.length === 0) {
    throw new Error('At least one reply button is required');
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cleanPhone,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: {
        text: String(bodyText ?? '').slice(0, 1024),
      },
      action: {
        buttons: normalizedButtons,
      },
    },
  };

  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  return parseMetaResponse(response);
}

export async function sendTextMessage({
  phoneNumberId,
  accessToken,
  graphVersion,
  to,
  text,
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const cleanPhone = normalizePhone(to);
  if (!cleanPhone) {
    throw new Error('Recipient phone number is required');
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cleanPhone,
    type: 'text',
    text: {
      body: String(text ?? ''),
    },
  };

  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  return parseMetaResponse(response);
}

export async function fetchTemplates({
  wabaId,
  accessToken,
  graphVersion,
}) {
  assertCredentials({ wabaId, accessToken });
  const version = getGraphVersion(graphVersion);

  const url = `${GRAPH_BASE_URL}/${version}/${wabaId}/message_templates?fields=name,language,status,category,components`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  return parseMetaResponse(response);
}

export async function fetchPhoneNumberInfo({
  phoneNumberId,
  accessToken,
  graphVersion,
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,status`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  return parseMetaResponse(response);
}

export async function fetchAppId({ accessToken, graphVersion }) {
  assertCredentials({ accessToken });
  const version = getGraphVersion(graphVersion);

  const url = `${GRAPH_BASE_URL}/${version}/app?fields=id,name`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const data = await parseMetaResponse(response);
  if (!data?.id) {
    throw new Error('Could not resolve Meta App ID from access token');
  }
  return String(data.id);
}

export async function getBusinessProfile({
  phoneNumberId,
  accessToken,
  graphVersion,
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const fields = 'about,address,description,email,profile_picture_url,websites,vertical';
  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/whatsapp_business_profile?fields=${fields}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const data = await parseMetaResponse(response);
  return data?.data?.[0] || {};
}

export async function updateBusinessProfile({
  phoneNumberId,
  accessToken,
  graphVersion,
  profile = {},
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const payload = {
    messaging_product: 'whatsapp',
  };

  for (const field of [
    'about',
    'address',
    'description',
    'email',
    'vertical',
    'profile_picture_handle',
  ]) {
    if (profile[field] !== undefined) {
      payload[field] = String(profile[field]).trim();
    }
  }

  if (Array.isArray(profile.websites)) {
    payload.websites = profile.websites
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .slice(0, 2);
  }

  const url = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/whatsapp_business_profile`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  return parseMetaResponse(response);
}

export async function uploadMediaFromUrl({
  phoneNumberId,
  accessToken,
  imageUrl,
  graphVersion,
}) {
  assertCredentials({ phoneNumberId, accessToken });
  const version = getGraphVersion(graphVersion);

  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) {
    throw new Error(`Failed to download header image (${imgRes.status})`);
  }

  const rawType = imgRes.headers.get('content-type') || 'image/jpeg';
  const contentType = rawType.split(';')[0].trim() || 'image/jpeg';
  const buffer = await imgRes.arrayBuffer();
  const ext = contentType.includes('png') ? 'png' : 'jpg';

  const formData = new FormData();
  formData.append('messaging_product', 'whatsapp');
  formData.append(
    'file',
    new Blob([buffer], { type: contentType }),
    `header.${ext}`
  );

  const uploadUrl = `${GRAPH_BASE_URL}/${version}/${phoneNumberId}/media`;
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    body: formData,
  });

  const data = await parseMetaResponse(uploadRes);
  if (!data?.id) {
    throw new Error('WhatsApp media upload did not return a media ID');
  }

  return String(data.id);
}

export async function uploadProfilePicture({
  appId,
  accessToken,
  graphVersion,
  fileBuffer,
  mimeType,
  fileSize,
  fileName = 'profile.jpg',
}) {
  assertCredentials({ accessToken });
  if (!appId) {
    const err = new Error('Missing Meta App ID (set WA_APP_ID in backend/.env)');
    err.status = 400;
    throw err;
  }

  const version = getGraphVersion(graphVersion);

  // Step 1: Create Resumable Upload session
  const sessionUrl = `${GRAPH_BASE_URL}/${version}/${appId}/uploads?file_name=${encodeURIComponent(
    fileName
  )}&file_length=${Number(fileSize)}&file_type=${encodeURIComponent(mimeType)}`;

  const sessionRes = await fetch(sessionUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const sessionData = await parseMetaResponse(sessionRes);
  const uploadSessionId = sessionData?.id;

  if (!uploadSessionId) {
    throw new Error('Meta upload session did not return an upload ID');
  }

  // Step 2: Upload binary file buffer to obtain profile_picture_handle (h)
  const uploadUrl = `${GRAPH_BASE_URL}/${version}/${uploadSessionId}`;
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
      'Content-Type': mimeType,
    },
    body: fileBuffer,
  });
  const uploadData = await parseMetaResponse(uploadRes);

  if (!uploadData?.h) {
    throw new Error('Meta resumable upload did not return a file handle (h)');
  }

  return uploadData.h;
}
