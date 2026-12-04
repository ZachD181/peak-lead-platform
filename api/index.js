const crypto = require("crypto");
const { INTRO_COUPON_ID, getIntroductoryOffer } = require("../lib/introductoryOffer");
const { recordOutcome, recordWebsiteSubmission, attributionProperties } = require("../lib/analytics");

const {
  authenticateWithLoginLimit,
  createPasswordResetToken,
resetPasswordWithToken,
  createClient,
createUser,
updateScoringRulesByClient,
  getUserById,
listClients,
  getUserByEmail,
  getClientBySlug,
  createLead,
  getLeadsByClient,
  updateLead,
  createActivity,
  getActivitiesByClient,
  getClientSettings,
updateClientScoringRules,
createSession,
getSession,
deleteSession,
getClientById,
getClientByCaptureKey,
getClientSettingsById,
updateClientScoringRulesById,
getUsersByClient,
getScoringRulesByClient,
updateClientStatus,
updateClientBilling,
finalizeCheckoutBilling,
updateUserPassword,
updateClientCompany,
updateUserProfile,
getCampaignsByClient,
createCampaign,
claimCheckoutReservation,
releaseCheckoutReservation,
saveCheckoutSessionId,
getCheckoutReservation,
deleteCheckoutReservation,
completeCheckoutReservation,

} = require("../lib/repository");

const repository =
  require("../lib/repository");

const {
  verifyPassword,
  createSessionToken,
  hashPassword,
} = require("../lib/auth");

const { calculateLeadScore } = require("../lib/scoring");

const {
  isValidStripeSubscription,
  hasValidTrial,
  isTemporaryStripeFailure,
  matchesExistingBillingIdentity,
} = require("../lib/billingValidation");

const {
  createStripeWebhookProcessor,
} = require("../lib/stripeWebhookProcessor");

const Stripe = require("stripe");

const stripe = new Stripe(
  process.env.STRIPE_SECRET_KEY
);

const isStripeLiveMode =
  process.env.STRIPE_SECRET_KEY?.startsWith(
    "sk_live_"
  ) === true;

  const stripeWebhookProcessor = createStripeWebhookProcessor({
  stripe,
  getClientById,
  updateClientBilling,
  finalizeCheckoutBilling,
  getCheckoutReservation,
  completeCheckoutReservation,
  isStripeLiveMode,
  async onSubscriptionOutcome(event, clientId, properties) {
    try {
      const users = await getUsersByClient(clientId);
      const owner = users.find(user => user.role === "owner");
      await recordOutcome(event, owner, properties);
    } catch { console.warn("HeyCatch billing outcome could not be recorded."); }
  },
});

const { Resend } = require("resend");

const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

  const {
  getDueFollowUps,
  groupRemindersByUser,
  buildReminderEmail,
  processReminderForUser,
  previewReminderForUser,
  getEligibleClientReminders,
} = require("../lib/followUpReminders");


const {
  updateReminderDeliveryStatus,
} = require("../lib/repository");

async function sendFollowUpReminder(email) {
  if (!resend) {
    throw new Error("Resend is not configured.");
  }

  if (!email?.to || !email?.subject || !email?.html) {
    throw new Error("Missing reminder email information.");
  }


  const result = await resend.emails.send({
    from: "Peak Lead Platform <noreply@peakleadplatform.com>",
    to: email.to,
    subject: email.subject,
    html: email.html,
  });

  if (result.error) {
    throw new Error(
      result.error.message || "Resend could not accept the reminder."
    );
  }

  if (!result.data?.id) {
    throw new Error("Resend did not return a message ID.");
  }

  return result.data.id;
}

async function sendTrackedFollowUpReminder(preparedReminder) {
  if (
    preparedReminder?.status !== "ready" ||
    !preparedReminder.deliveryId
  ) {
    throw new Error("Reminder is not ready to send.");
  }

  // If sending fails or its outcome is uncertain,
  // leave the record as "sending" to prevent automatic retries.
  const messageId = await sendFollowUpReminder(
    preparedReminder.email
  );

  const delivery = await updateReminderDeliveryStatus(
    preparedReminder.deliveryId,
    "sent",
    messageId
  );

  if (!delivery) {
    throw new Error(
      "Email accepted by Resend, but delivery status was not updated."
    );
  }

  return {
    status: "sent",
    messageId,
  };
}

async function runFollowUpReminderJob() {
  if (process.env.ENABLE_FOLLOW_UP_EMAILS !== "true") 
    {
    return {
      status: "disabled",
      sent: 0,
    };
  }
  

  const reminders = await getEligibleClientReminders();

  const reminderDate = new Date().toISOString().slice(0, 10);
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const reminder of reminders) {
    try {
      const prepared = await processReminderForUser(
        reminder.clientId,
        reminder.user,
        reminder.leads,
        reminderDate
      );

      if (prepared.status !== "ready") {
        skipped++;
        continue;
      }

      await sendTrackedFollowUpReminder(prepared);
      sent++;
    } catch (error) {
      failed++;
      console.error("Follow-up reminder processing failed:", error.message);
    }
  }

  return {
    status: "completed",
    sent,
    skipped,
    failed,
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });

  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;

      if (body.length > 50000) {
        reject(new Error("Request too large."));
      }
    });

    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON."));
      }
    });

    req.on("error", reject);
  });
}


function readRawBody(req, maxBytes = Infinity) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let oversized = false;

    req.on("data", (chunk) => {
      if (oversized) return;
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > maxBytes) {
        oversized = true; chunks.length = 0;
        const error = new Error("Request too large."); error.status = 413;
        reject(error); return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });

    req.on("error", reject);
  });
}

function cleanText(value, maxLength = 500) {
  return String(value || "").trim().slice(0, maxLength);
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function handleUpdateProfile(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  const input =
    await readBody(req);

  const name =
    cleanText(input.name, 150);

  const email =
    cleanText(input.email, 254)
      .toLowerCase();

  if (!name) {
    return sendJson(res, 400, {
      error: "Name is required.",
    });
  }

  if (!validEmail(email)) {
    return sendJson(res, 400, {
      error:
        "A valid email address is required.",
    });
  }

  const existingUser =
    await getUserByEmail(email);

  if (
    existingUser &&
    existingUser.id !== session.userId
  ) {
    return sendJson(res, 409, {
      error:
        "A user with that email already exists.",
    });
  }

  const user =
    await updateUserProfile(
      session.userId,
      {
        name,
        email,
      }
    );

  if (!user) {
    return sendJson(res, 404, {
      error: "User account not found.",
    });
  }

  return sendJson(res, 200, {
    success: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      status: user.status,
    },
  });
}
async function handleGetCampaigns(req, res, session) {
  const campaigns =
    await getCampaignsByClient(session.clientId);

  return sendJson(res, 200, {
    campaigns,
  });
}
async function handleCreateLead(
  req,
  res,
  session
) {
  const input = await readBody(req);
  const client =
  await getClientById(session.clientId);

if (!client) {
  return sendJson(res, 404, {
    error: "Client account not found.",
  });
}


const scoringRules =
  await getScoringRulesByClient(
    session.clientId
  );

  const campaignId =
  cleanText(input.campaignId, 100) || null;

if (campaignId) {
  const campaigns =
    await getCampaignsByClient(
      session.clientId
    );

  const campaignBelongsToClient =
    campaigns.some(
      (campaign) =>
        campaign.id === campaignId
    );

  if (!campaignBelongsToClient) {
    return sendJson(res, 400, {
      error: "Invalid campaign.",
    });
  }
}

  

  const name = cleanText(input.name, 100);
  const email = cleanText(input.email, 254).toLowerCase();

  if (!name) {
    return sendJson(res, 400, {
      error: "Name is required.",
    });
  }

  if (!validEmail(email)) {
    return sendJson(res, 400, {
      error: "A valid email is required.",
    });
  }
  

 const scoring = calculateLeadScore(
  input,
  scoringRules
);

  const now = new Date().toISOString();

  const lead = {
    id: crypto.randomUUID(),
    clientId: session.clientId,
    campaignId,

    name,
    email,

    phone: cleanText(input.phone, 30),
    location: cleanText(input.location, 100),

    urgency: cleanText(input.urgency, 100),
    readiness: cleanText(input.readiness, 100),
    notes: cleanText(input.notes, 2000),

    source: cleanText(input.source || "direct", 100),

    utmSource: cleanText(input.utmSource, 200),
    utmMedium: cleanText(input.utmMedium, 200),
    utmCampaign: cleanText(input.utmCampaign, 300),
    utmTerm: cleanText(input.utmTerm, 300),
    utmContent: cleanText(input.utmContent, 300),

    gclid: cleanText(input.gclid, 500),

    landingPage: cleanText(input.landingPage, 500),
    referrer: cleanText(input.referrer, 1000),

    firstVisit: input.firstVisit || now,

    ...scoring,

    stage: "New",

    createdAt: now,
    updatedAt: now,
  };

  const savedLead = await createLead(lead);

  await createActivity({
    id: crypto.randomUUID(),
    clientId: session.clientId,
    leadId: savedLead.id,
    type: "Captured",
    detail: `Lead scored ${savedLead.score} and classified as ${savedLead.tier}.`,
    createdAt: now,
  });

  return sendJson(res, 201, {
    lead: {
      id: savedLead.id,
      name: savedLead.name,
      score: savedLead.score,
      tier: savedLead.tier,
      recommendedAction: savedLead.recommendedAction,
    },
  });
}

async function handleCaptureLead(req, res) {
  const captureKey = cleanText(
    req.headers["x-capture-key"],
    200
  );

  if (!captureKey) {
    return sendJson(res, 401, {
      error: "Capture key is required.",
    });
  }

  const client =
    await getClientByCaptureKey(captureKey);

  if (!client) {
    return sendJson(res, 401, {
      error: "Invalid capture key.",
    });
  }

  const subscriptionStatus =
  client.subscription_status ||
  client.subscriptionStatus ||
  "";

const trialEndsAt =
  client.trial_ends_at ||
  client.trialEndsAt ||
  null;

const hasAccess =
  subscriptionStatus === "active" ||
  (
    subscriptionStatus === "trialing" &&
    trialEndsAt &&
    new Date(trialEndsAt).getTime() > Date.now()
  );

if (!hasAccess) {
  return sendJson(res, 402, {
    error: "Subscription required.",
    code: "SUBSCRIPTION_REQUIRED",
  });
}

  const session = {
    clientId: client.id,
  };

  

  return handleCreateLead(
    req,
    res,
    session
  );
}

async function handleCreateCampaign(req, res, session) {
  const body = await readBody(req);

  const name = cleanText(body.name, 120);

  if (!name) {
    return sendJson(res, 400, {
      error: "Campaign name is required.",
    });
  }

  const allowedStatuses = [
    "active",
    "paused",
    "completed",
  ];

  const status = allowedStatuses.includes(body.status)
    ? body.status
    : "active";

  const campaign = await createCampaign(
    session.clientId,
    {
      name,
      source: cleanText(body.source, 80),
      budget:
        body.budget === "" ||
        body.budget === null ||
        body.budget === undefined
          ? null
          : Number(body.budget),
      startDate: body.startDate || null,
      endDate: body.endDate || null,
      landingPageUrl: cleanText(
        body.landingPageUrl,
        500
      ),
      status,
    }
  );

  return sendJson(res, 201, {
    campaign,
  });
}

async function handleCreateCheckoutSession(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  if (!session.clientId) {
    return sendJson(res, 400, {
      error:
        "Peak administrators do not require subscriptions.",
    });
  }

  const client =
    await getClientById(session.clientId);

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }
const trialUsed =
  client.trial_used === true ||
  client.trialUsed === true;

const hasBillingHistory = Boolean(
  client.billing_customer_id ||
  client.billingCustomerId ||
  client.billing_subscription_id ||
  client.billingSubscriptionId
);

const eligibleForTrial =
  !trialUsed && !hasBillingHistory;
let introOffer = null;
if (eligibleForTrial && process.env.STRIPE_INTRO_OFFER_ENABLED === "true") {
  try {
    const price = await stripe.prices.retrieve(process.env.STRIPE_PRICE_ID);
    introOffer = await getIntroductoryOffer(stripe, price, { enabled: true, create: true });
  } catch {
    return sendJson(res, 503, { error: "The introductory offer could not be verified. Please try again shortly; no checkout was created." });
  }
}
  const existingSubscriptionId =
  client.billing_subscription_id ||
  client.billingSubscriptionId;

let existingSubscription = null;

if (existingSubscriptionId) {
  existingSubscription =
    await stripe.subscriptions.retrieve(
      existingSubscriptionId
    );

  if (
    isValidStripeSubscription(
      existingSubscription,
      client.id,
      isStripeLiveMode
    )
  ) {
    return sendJson(res, 409, {
      error:
        "You already have an active subscription or free trial. Manage your subscription from the billing page.",
    });
  }
}

  const reservation =
    await getCheckoutReservation(client.id);

 if (
  reservation &&
  reservation.status === "pending" &&
  reservation.checkout_session_id
) {
  const existingCheckoutSession =
    await stripe.checkout.sessions.retrieve(
      reservation.checkout_session_id
    );

  const sessionClientId =
    existingCheckoutSession.metadata?.clientId;

  const sessionModeMatches =
    existingCheckoutSession.livemode ===
    isStripeLiveMode;

  if (
    existingCheckoutSession.id !==
      reservation.checkout_session_id ||
    sessionClientId !== String(client.id) ||
    !sessionModeMatches ||
    existingCheckoutSession.mode !== "subscription"
  ) {
    console.error(
      "Existing Checkout session failed validation:",
      existingCheckoutSession.id
    );

    return sendJson(res, 409, {
      error:
        "The existing Checkout session could not be verified. Please contact support.",
    });
  }

  if (existingCheckoutSession.status === "open") {
    const hasIntroOffer = existingCheckoutSession.metadata?.introOffer === INTRO_COUPON_ID;
    if (introOffer && hasIntroOffer !== Boolean(introOffer.available)) {
      await stripe.checkout.sessions.expire(existingCheckoutSession.id);
      const cleared = await deleteCheckoutReservation(client.id, reservation.id, existingCheckoutSession.id);
      return sendJson(res, 409, { error: cleared
        ? "Your available billing offer has changed. Please refresh this page and select Start trial again to review the current terms."
        : "Checkout terms changed. Please contact support before trying again." });
    }
    if (!existingCheckoutSession.url) {
      return sendJson(res, 409, {
        error:
          "The existing Checkout URL is unavailable. Please contact support.",
      });
    }

    return sendJson(res, 200, {
      url: existingCheckoutSession.url,
    });
  }

  if (existingCheckoutSession.status === "expired") {
    const reservationDeleted =
      await deleteCheckoutReservation(
        client.id,
        reservation.id,
        reservation.checkout_session_id
      );

    if (!reservationDeleted) {
      return sendJson(res, 409, {
        error:
          "The expired Checkout reservation could not be cleared. Please try again later.",
      });
    }

    return sendJson(res, 409, {
      error:
        "Your previous Checkout session expired. Please click Subscribe again to start a new session.",
    });
  }

  if (existingCheckoutSession.status === "complete") {
    return sendJson(res, 409, {
      error:
        "Your Checkout was completed. We are verifying your subscription. Please refresh your billing page shortly.",
    });
  }

  return sendJson(res, 409, {
    error:
      "The existing Checkout session has an unexpected status. Please contact support.",
  });
}
if (
  reservation &&
  reservation.status === "pending" &&
  !reservation.checkout_session_id
) {
  const reservationAgeMs =
    Date.now() -
    new Date(reservation.created_at).getTime();

  console.warn(
    "Checkout reservation has no saved Stripe session:",
    {
      reservationId: reservation.id,
      ageSeconds: Math.floor(reservationAgeMs / 1000),
    }
  );

  return sendJson(res, 409, {
    error:
      reservationAgeMs < 120000
        ? "Your Checkout request may still be processing. Please wait a moment before trying again."
        : "Your previous Checkout request was interrupted. Please contact support so we can safely verify it.",
  });
}


    if (reservation) {
  const canReuseCompletedReservation =
    reservation.status === "completed" &&
    existingSubscriptionId &&
    existingSubscription?.status === "canceled" &&
    existingSubscription.livemode === isStripeLiveMode &&
    existingSubscription.metadata?.clientId === String(client.id) &&
    existingSubscription.customer ===
      (client.billing_customer_id || client.billingCustomerId);

  if (!canReuseCompletedReservation) {
    return sendJson(res, 409, {
      error:
        reservation.status === "completed"
          ? "Checkout has already been completed. Please refresh your billing page."
          : "A Checkout attempt already exists. Please wait while we verify its status.",
    });
  }
}
  const user =
    await getUserById(session.userId);

  if (!user) {
    return sendJson(res, 404, {
      error: "User account not found.",
    });
  }

  const origin =
    `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;

    const existingStripeCustomerId =
  client.billing_customer_id ??
  client.billingCustomerId;

const checkoutCustomer = existingStripeCustomerId
  ? { customer: existingStripeCustomerId }
  : { customer_email: user.email };

    const reservationClaimed =
    await claimCheckoutReservation(client.id);

  if (!reservationClaimed) {
    return sendJson(res, 409, {
      error:
        "A Checkout attempt is already in progress. Please refresh your billing page and try again shortly.",
    });
  }

    let checkoutSession;

  try {

   checkoutSession =
    await stripe.checkout.sessions.create({
     mode: "subscription",
     ...(introOffer?.available ? { discounts: [{ coupon: INTRO_COUPON_ID }] } : {}),
     custom_text: { submit: { message: introOffer?.available
       ? "14 days free, then $99/month for your first two paid months, then $200/month. New businesses only; first 10 trial activations. Your offer is confirmed when Checkout completes. Renews automatically unless canceled before the next charge."
       : "14 days free for eligible new businesses, then the monthly price shown in Checkout. Renews automatically unless canceled before the next charge. Returning subscribers do not receive another trial." } },

...checkoutCustomer,
      line_items: [
        {
          price:
            process.env.STRIPE_PRICE_ID,
          quantity: 1,
        },
      ],

      success_url:
        `${origin}/billing.html?success=true`,

      cancel_url:
        `${origin}/billing.html?canceled=true`,

      metadata: {
        clientId: client.id,
        userId: user.id,
        ...(introOffer?.available ? { introOffer: INTRO_COUPON_ID } : {}),
      },

      payment_method_collection: "always",

subscription_data: {
  ...(eligibleForTrial
    ? { trial_period_days: 14 }
    : {}),
  metadata: {
    clientId: client.id,
    ...(introOffer?.available ? { introOffer: INTRO_COUPON_ID } : {}),
  },
},
       }, {
  idempotencyKey:
    `peak-checkout-${reservationClaimed.id}`,
});

      } catch (error) {
  const exhaustedIntroCoupon = ["coupon_expired", "coupon_max_redemptions_reached", "coupon_invalid"].includes(error.code) ||
    (error.type === "StripeInvalidRequestError" && /coupon.*(?:used up|maximum.*redemption|expired|not valid)/i.test(error.message || ""));
  if (introOffer?.available && exhaustedIntroCoupon) {
    await releaseCheckoutReservation(client.id, reservationClaimed.id);
    return sendJson(res, 409, { error: "The introductory places have just filled. Please refresh and review the regular price before starting a new checkout." });
  }
  const uncertainStripeResult =
    error.type === "StripeConnectionError" ||
    error.type === "StripeAPIConnectionError" ||
    error.type === "StripeAPIError" ||
    error.type === "StripeRateLimitError" ||
    error.code === "ETIMEDOUT" ||
    error.code === "ECONNRESET" ||
    (typeof error.statusCode === "number" &&
      error.statusCode >= 500);

  console.error(
    "Stripe Checkout creation failed:",
    {
      reservationId: reservationClaimed.id,
      errorType: error.type,
      errorCode: error.code,
      statusCode: error.statusCode,
      uncertainStripeResult,
      message: error.message,
    }
  );

  return sendJson(res, 503, {
    error: uncertainStripeResult
      ? "Stripe may have created your Checkout session. Please contact support before trying again."
      : "Stripe could not create your Checkout session. Please contact support if the problem continues.",
  });
}

  let sessionSaved = false;

try {
  sessionSaved = await saveCheckoutSessionId(
  client.id,
  reservationClaimed.id,
  checkoutSession.id,
  checkoutSession.expires_at
);
} catch (error) {
  console.error(
    "Failed to save Stripe Checkout session:",
    error
  );
}

  if (!sessionSaved) {
    try {
      await stripe.checkout.sessions.expire(
        checkoutSession.id
      );
    } catch (error) {
      console.error(
        "Failed to expire untracked Checkout session:",
        error
      );
    }

    return sendJson(res, 503, {
      error:
        "Checkout could not be finalized. Please contact support before trying again.",
    });
  }

  return sendJson(res, 200, {
    url: checkoutSession.url,
  });
}

async function handleForgotPassword(req, res) {
  const input = await readBody(req);

  const email =
    cleanText(input.email, 254).toLowerCase();

  if (!validEmail(email)) {
    return sendJson(res, 200, {
      success: true,
    });
  }

  const user =
    await getUserByEmail(email);

  if (!user) {
    return sendJson(res, 200, {
      success: true,
    });
  }

  const resetToken =
    crypto.randomBytes(32).toString("hex");

  const tokenHash =
    crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");

  const expiresAt =
    new Date(
      Date.now() + 30 * 60 * 1000
    ).toISOString();

  const resetRecord =
    await createPasswordResetToken({
      userId: user.id,
      tokenHash,
      expiresAt,
  });

if (!resetRecord) {
  return sendJson(res, 200, {
    success: true,
  });
}

 const origin =
  process.env.APP_URL || "http://localhost:3000";

const resetUrl =
  `${origin}/reset-password.html?token=${resetToken}`;
 

  if (resend) {
    const resendResult = await resend.emails.send({
    from: "Peak Lead Platform <noreply@peakleadplatform.com>",
    to: email,
    subject: "Reset your Peak password",
    html: `
      <h2>Reset your Peak password</h2>
      <p>We received a request to reset your password.</p>
      <p>
        <a href="${resetUrl}">Reset your password</a>
      </p>
      <p>This link expires in 30 minutes.</p>
      <p>If you did not request this, you can ignore this email.</p>
    `,
  });
 if (resendResult.error) {
  console.error("Password reset email failed:", resendResult.error.message);
}

}

return sendJson(res, 200, {
  success: true,
});
}

async function handleStripeWebhook(req, res) {
const signature =
    req.headers["stripe-signature"];

  if (!signature) {
    return sendJson(res, 400, {
      error: "Missing Stripe signature.",
    });
  }

  const webhookSecret =
    process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    return sendJson(res, 500, {
      error: "Stripe webhook is not configured.",
    });
  }

  let event;

  try {
   const rawBody = await readRawBody(req);



event = stripe.webhooks.constructEvent(
  rawBody,
  signature,
  webhookSecret
);
  } catch (error) {
    console.error(
      "Stripe webhook verification failed:",
      error.message
    );

    return sendJson(res, 400, {
      error: "Invalid Stripe webhook.",
    });
  }

try {
    if (event.type === "checkout.session.completed") {
      await stripeWebhookProcessor.processCheckout(
        event.data.object
      );
    }


    if (event.type === "customer.subscription.updated") {
      await stripeWebhookProcessor.processSubscriptionUpdate(
        event.data.object
      );
    }


    if (event.type === "customer.subscription.deleted") {
      await stripeWebhookProcessor.processCancellation(
        event.data.object
      );
    }

    return sendJson(res, 200, {
      received: true,
    });
  } catch (error) {

    console.error(
      "Stripe webhook processing failed:",
      error
    );

    return sendJson(res, 500, {
      error:
        "Unable to process Stripe webhook.",
    });
  }
}

async function handleAdminCreateClient(req, res) {
  const input = await readBody(req);

  const companyName =
    cleanText(input.companyName, 150);

  const ownerName =
    cleanText(input.ownerName, 150);

  const ownerEmail =
    cleanText(input.ownerEmail, 254)
      .toLowerCase();

  const ownerPassword =
    String(input.ownerPassword || "");

  const industry =
    cleanText(input.industry, 100);

  if (
    !companyName ||
    !ownerName ||
    !ownerEmail ||
    !ownerPassword
  ) {
    return sendJson(res, 400, {
      error:
        "Company name, owner name, email, and password are required.",
    });
  }

  if (!validEmail(ownerEmail)) {
    return sendJson(res, 400, {
      error: "A valid owner email is required.",
    });
  }

  if (ownerPassword.length < 10) {
    return sendJson(res, 400, {
      error:
        "Owner password must be at least 10 characters.",
    });
  }

  const existingUser =
    await getUserByEmail(ownerEmail);

  if (existingUser) {
    return sendJson(res, 409, {
      error:
        "A user with that email already exists.",
    });
  }

  const slug =
    companyName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  const existingClient =
    await getClientBySlug(slug);

  if (existingClient) {
    return sendJson(res, 409, {
      error:
        "A customer with that company name already exists.",
    });
  }

  const now = new Date().toISOString();

  const trialEndsAt = new Date(
  Date.now() + 14 * 24 * 60 * 60 * 1000
).toISOString();

  const client = await createClient({
    id: crypto.randomUUID(),

    name: companyName,
    slug,
    industry,

    status: "active",
    plan: "standard",
    subscriptionStatus: "trial",
    trialEndsAt: trialEndsAt,

    createdAt: now,
    updatedAt: now,
  });

  const passwordData =
    await hashPassword(ownerPassword);

  const owner = await createUser({
    id: crypto.randomUUID(),

    clientId: client.id,

    name: ownerName,
    email: ownerEmail,

    role: "owner",
    status: "active",

    passwordSalt:
      passwordData.salt,

    passwordHash:
      passwordData.hash,

    createdAt: now,
    updatedAt: now,
  });

  await updateScoringRulesByClient(
    client.id,
    {
      immediately: 30,
      within30Days: 25,
      oneToThreeMonths: 18,
      threeToSixMonths: 10,
      researching: 4,

      readyToBuy: 25,
      activelyComparing: 20,
      gettingEstimates: 14,
      earlyResearch: 6,

      phone: 8,
      notes: 4,

      highPriorityThreshold: 75,
      qualifiedThreshold: 55,
    }
  );

  return sendJson(res, 201, {
    success: true,

    client: {
      id: client.id,
      name: client.name,
      slug: client.slug,
    },

    owner: {
      id: owner.id,
      name: owner.name,
      email: owner.email,
      role: owner.role,
    },
  });
}
async function handleRegister(req, res) {
  const input = await readBody(req);

  const companyName =
    cleanText(input.companyName, 150);

  const ownerName =
    cleanText(input.ownerName, 150);

  const ownerEmail =
    cleanText(input.ownerEmail, 254)
      .toLowerCase();

  const ownerPassword =
    String(input.ownerPassword || "");

  const industry =
    cleanText(input.industry, 100);

  if (
    !companyName ||
    !ownerName ||
    !ownerEmail ||
    !ownerPassword
  ) {
    return sendJson(res, 400, {
      error:
        "Company name, owner name, email, and password are required.",
    });
  }

  if (!validEmail(ownerEmail)) {
    return sendJson(res, 400, {
      error:
        "A valid email address is required.",
    });
  }

  if (ownerPassword.length < 10) {
    return sendJson(res, 400, {
      error:
        "Password must be at least 10 characters.",
    });
  }

  const existingUser =
    await getUserByEmail(ownerEmail);

  if (existingUser) {
    return sendJson(res, 409, {
      error:
        "An account with that email already exists.",
    });
  }

  const slug =
    companyName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  if (!slug) {
    return sendJson(res, 400, {
      error:
        "Please enter a valid business name.",
    });
  }

  const existingClient =
    await getClientBySlug(slug);

  if (existingClient) {
    return sendJson(res, 409, {
      error:
        "An account with that business name already exists.",
    });
  }

  const now =
    new Date().toISOString();

  const client = await createClient({
  id: crypto.randomUUID(),
  name: companyName,
  slug,
  industry,
  status: "active",
  plan: "standard",
  subscriptionStatus: "inactive",
  trialEndsAt: null,

      createdAt: now,
      updatedAt: now,
    });

  const passwordData =
    await hashPassword(ownerPassword);

  const owner =
    await createUser({
      id: crypto.randomUUID(),

      clientId: client.id,

      name: ownerName,
      email: ownerEmail,

      role: "owner",
      status: "active",

      passwordSalt:
        passwordData.salt,

      passwordHash:
        passwordData.hash,

      createdAt: now,
      updatedAt: now,
    });

  await updateScoringRulesByClient(
    client.id,
    {
      immediately: 30,
      within30Days: 25,
      oneToThreeMonths: 18,
      threeToSixMonths: 10,
      researching: 4,

      readyToBuy: 25,
      activelyComparing: 20,
      gettingEstimates: 14,
      earlyResearch: 6,

      phone: 8,
      notes: 4,

      highPriorityThreshold: 75,
      qualifiedThreshold: 55,
    }
  );

  await recordOutcome("signup_completed", owner, { plan: client.plan || "standard", ...attributionProperties(input.attribution) }, req);

  return sendJson(res, 201, {
    success: true,

    message:
      "Your Peak account has been created.",

    client: {
      id: client.id,
      name: client.name,
      slug: client.slug,
    },

    owner: {
      id: owner.id,
      name: owner.name,
      email: owner.email,
      role: owner.role,
    },
  });
}

async function handleAdminUpdateScoringRules(
  req,
  res,
  clientId
) {
  const input = await readBody(req);

  const rules =
    input.scoringRules;

  if (!rules || typeof rules !== "object") {
    return sendJson(res, 400, {
      error: "Valid scoring rules are required.",
    });
  }

  const savedRules =
    await updateScoringRulesByClient(
      clientId,
      rules
    );

  if (!savedRules) {
    return sendJson(res, 404, {
      error: "Customer not found.",
    });
  }

  return sendJson(res, 200, {
    success: true,
    scoringRules: savedRules,
  });
}

async function handlePipeline(req, res, session) {
  const client = await getClientById(
    session.clientId
  );

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }

  const leads = await getLeadsByClient(
    session.clientId
  );

  const activities =
    await getActivitiesByClient(
      session.clientId
    );

  const users = await getUsersByClient(
      session.clientId
);

  return sendJson(res, 200, {
    client: {
      id: session.clientId,
      name: client.name,
      slug: client.slug,
    },

    leads,
    activities,

    users: users
  .filter((user) => user.status === "active")
  .map((user) => ({
    id: user.id,
    name: user.name,
    role: user.role,
  })),
  

    metrics: {
      total: leads.length,

      highPriority: leads.filter(
        (lead) => lead.score >= 75
      ).length,

      qualified: leads.filter(
        (lead) => lead.score >= 55
      ).length,

      active: leads.filter(
        (lead) =>
          !["Closed", "Lost"].includes(
            lead.stage
          )
      ).length,
    },
  });
}

async function handleCreateBillingPortal(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  if (!session.clientId) {
    return sendJson(res, 400, {
      error:
        "Peak administrators do not have customer billing.",
    });
  }

  const client =
    await getClientById(session.clientId);

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }

  const billingCustomerId =
    client.billing_customer_id ||
    client.billingCustomerId;

  if (!billingCustomerId) {
    return sendJson(res, 400, {
      error:
        "No Stripe customer is connected to this account yet.",
    });
  }

  const origin =
    `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;

  const portalSession =
    await stripe.billingPortal.sessions.create({
      customer: billingCustomerId,
      return_url: `${origin}/billing.html`,
    });

  return sendJson(res, 200, {
    url: portalSession.url,
  });
}

async function handleUpdateLead(
  req,
  res,
  leadId,
  session
) {
  const input = await readBody(req);

  if (
    input.assignedUserId !== undefined &&
    input.assignedUserId !== null
  ) {
    const assignedUserId = cleanText(
      input.assignedUserId,
      100
    );

    const users = await getUsersByClient(
      session.clientId
    );

    const validUser = users.some(
      (user) => String(user.id) === assignedUserId && user.status === "active"
    );

    if (!validUser) {
      return sendJson(res, 400, {
        error: "Invalid assigned user.",
      });
    }
  }

  const existingLeads = await getLeadsByClient(session.clientId);

const previousLead = existingLeads.find(
  (lead) => String(lead.id) === String(leadId)
);

if (input.followUpCompleted === true) {
  if (!previousLead?.nextFollowUp) {
    return sendJson(res, 400, {
      error: "There is no scheduled follow-up to complete.",
    });
  }
}

  const updatedAt = new Date().toISOString();

  const lead = await updateLead(
    session.clientId,
    cleanText(leadId, 100),
    {
      stage:
        input.stage === undefined
          ? undefined
          : cleanText(input.stage, 100),

      notes:
        input.notes === undefined
          ? undefined
          : cleanText(input.notes, 3000),

          nextFollowUp:
  input.nextFollowUp === undefined
    ? undefined
    : input.nextFollowUp === null
      ? null
      : cleanText(input.nextFollowUp, 100),

      recommendedAction:
        input.recommendedAction === undefined
          ? undefined
          : cleanText(
              input.recommendedAction,
              500
            ),
       assignedUserId:
           input.assignedUserId === undefined
           ? undefined
           : input.assignedUserId === null
           ? null
      : cleanText(input.assignedUserId, 100),
        updatedAt,
    }
  );

  if (!lead) {
    return sendJson(res, 404, {
      error: "Lead not found.",
    });
  }

  const changes = [];

if (previousLead) {
  if (previousLead.stage !== lead.stage) {
    changes.push(
      `Stage changed from ${previousLead.stage || "None"} to ${lead.stage || "None"}.`
    );
  }

  if ((previousLead.notes || "") !== (lead.notes || "")) {
    changes.push("Lead notes updated.");
  }

 const oldFollowUp = previousLead.nextFollowUp || null;
const newFollowUp = lead.nextFollowUp || null;

const formatFollowUp = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "America/Denver",
      });
};

const oldTime = oldFollowUp ? new Date(oldFollowUp).getTime() : null;
const newTime = newFollowUp ? new Date(newFollowUp).getTime() : null;

if (oldTime !== newTime) {
  if (oldFollowUp && !newFollowUp) {
    if (input.followUpCompleted === true) {
  changes.push(
    `Follow-up completed on ${formatFollowUp(updatedAt)}.`
  );
} else {
  changes.push("Follow-up cleared.");
}
  } else if (!oldFollowUp && newFollowUp) {
    changes.push(`Follow-up scheduled for ${formatFollowUp(newFollowUp)}.`);
  } else if (oldFollowUp && newFollowUp) {
    changes.push(
      `Follow-up rescheduled from ${formatFollowUp(oldFollowUp)} to ${formatFollowUp(newFollowUp)}.`
    );
  }
}
}

let activityType = "Updated";

if (changes.length === 1) {
  const change = changes[0];

  if (change.startsWith("Stage changed")) {
    activityType = "Stage Changed";
  } else if (change.startsWith("Lead notes updated")) {
    activityType = "Notes Updated";
  } else if (change.startsWith("Follow-up scheduled")) {
    activityType = "Follow-Up Scheduled";
  } else if (change.startsWith("Follow-up rescheduled")) {
    activityType = "Follow-Up Rescheduled";
  } else if (change.startsWith("Follow-up completed")) {
    activityType = "Follow-Up Completed";
  } else if (change.startsWith("Follow-up cleared")) {
    activityType = "Follow-Up Cleared";
  }
}

  if (changes.length > 0) {
  await createActivity({
    id: crypto.randomUUID(),
    clientId: session.clientId,
    leadId: lead.id,
    type: activityType,
    detail: changes.join(" "),
    createdAt: updatedAt,
  });
  
}

  return sendJson(res, 200, {
    lead,
  });
}
async function handleGetSettings(res, session) {
  const client = await getClientSettingsById(
    session.clientId
  );

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }

  const scoringRules = await getScoringRulesByClient(
    session.clientId
  );

  return sendJson(res, 200, {
    client: {
      ...client,
      scoringRules: scoringRules || client.scoringRules || null,
    },
  });
}

async function handleUpdateSettings(
  req,
  res,
  session
) {
  const input = await readBody(req);

  const rules = input.scoringRules;

  if (!rules || typeof rules !== "object") {
    return sendJson(res, 400, {
      error: "Valid scoring rules are required.",
    });
  }

 const savedRules =
  await updateScoringRulesByClient(
    session.clientId,
    rules
  );

if (!savedRules) {
  return sendJson(res, 404, {
    error: "Client account not found.",
  });
}

return sendJson(res, 200, {
  success: true,
  scoringRules: savedRules,
});

}

async function handleLogin(req, res) {
  const input = await readBody(req);

  const email = cleanText(
    input.email,
    254
  ).toLowerCase();

  const password = String(
    input.password || ""
  );

  if (!email || !password) {
    return sendJson(res, 400, {
      error: "Email and password are required.",
    });
  }

    const loginResult = await authenticateWithLoginLimit(
    email,
    password,
    verifyPassword
  );

  if (loginResult.blocked) {
    return sendJson(res, 429, {
      error: "Too many login attempts. Please try again later.",
    });
  }

    if (!loginResult.user || loginResult.user.status !== "active") {
    return sendJson(res, 401, {
      error: "Invalid email or password.",
    });
  }

  const user = loginResult.user;

const token = createSessionToken();

const now = new Date();

const expiresAt = new Date(
  now.getTime() + 1000 * 60 * 60 * 8
);

await createSession({
  id: token,
  userId: user.id,
  clientId: user.clientId,
  expiresAt: expiresAt.toISOString(),
  createdAt: now.toISOString(),
});

const secureCookie =
  process.env.NODE_ENV === "production"
    ? ["Secure"]
    : [];

res.setHeader(
  "Set-Cookie",
  [
    `peak_session=${token}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    ...secureCookie,
    `Max-Age=${60 * 60 * 8}`,
  ].join("; ")
);

await recordOutcome("login_completed", user, {}, req);

return sendJson(res, 200, {
  success: true,
  user: {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    clientId: user.clientId,
  },
});
}

function getCookie(req, name) {
  const cookieHeader = String(
    req.headers.cookie || ""
  );

  const cookies = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);

  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");

    if (separator === -1) continue;

    const key = cookie.slice(0, separator);
    const value = cookie.slice(separator + 1);

    if (key === name) {
      return value;
    }
  }

  return "";
}
async function requirePeakAdmin(req, res) {
  const session = await requireSession(req, res);

  if (!session) {
    return null;
  }

  const user = await getUserById(
    session.userId
  );

  if (!user) {
    sendJson(res, 401, {
      error: "User account not found.",
    });

    return null;
  }

  if (user.role !== "peak_admin") {
    sendJson(res, 403, {
      error: "Peak administrator access required.",
    });

    return null;
  }

  return {
    session,
    user,
  };
}
async function handleAdminClients(res) {
  const clients = await listClients();

  return sendJson(res, 200, {
    clients: clients.map((client) => ({
      id: client.id,
      name: client.name,
      slug: client.slug,
      industry: client.industry || "",

      status:
        client.status || "active",

      plan:
        client.plan || "standard",

      subscriptionStatus:
        client.subscription_status ||
        client.subscriptionStatus ||
        "trial",

      createdAt:
        client.created_at ||
        client.createdAt,
    })),
  });
}


function isTrustedCsrfOrigin(req) {
  const trustedOrigins = new Set([
    "http://localhost:3000",
  ]);

  if (process.env.APP_URL) {
    try {
      const appUrl = new URL(process.env.APP_URL);
      if (appUrl.protocol === "https:") {
        trustedOrigins.add(appUrl.origin);
      }
    } catch {
      // Ignore an invalid APP_URL.
    }
  }
  if (process.env.VERCEL_ENV === "preview") {
    trustedOrigins.add(
      "https://peak-lead-platform-git-sandbox-testing-zachd181s-projects.vercel.app"
    );
  }

  if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL) {
    trustedOrigins.add(`https://${process.env.VERCEL_URL}`);
  }
  const origin = req.headers.origin;

  if (typeof origin !== "string") {
    return false;
  }

  try {
    return trustedOrigins.has(new URL(origin).origin) &&
      new URL(origin).href === `${new URL(origin).origin}/`;
  } catch {
    return false;
  }
}


async function requireSession(req, res) {
  const sessionId = getCookie(
    req,
    "peak_session"
  );

  if (!sessionId) {
    sendJson(res, 401, {
      error: "Authentication required.",
    });

    return null;
  }

  const session = await getSession(sessionId);

  if (!session) {
    sendJson(res, 401, {
      error: "Session expired or invalid.",
    });

    return null;
  }

  const unsafeMethod = ["POST", "PATCH", "PUT", "DELETE"]
    .includes(req.method);

  if (unsafeMethod && !isTrustedCsrfOrigin(req)) {
    sendJson(res, 403, {
      error: "Forbidden: invalid request origin.",
    });

    return null;
  }

  return session;
}

async function requireActiveSubscription(req, res) {
  const session = await requireSession(req, res);

  if (!session) {
    return null;
  }

  // Peak admins do not belong to a client account.
  if (!session.clientId) {
    return session;
  }

  const client = await getClientById(session.clientId);

  if (!client) {
    sendJson(res, 404, {
      error: "Client account not found.",
    });
    return null;
  }

  const subscriptionStatus =
    client.subscription_status ||
    client.subscriptionStatus ||
    "";

  const trialEndsAt =
    client.trial_ends_at ||
    client.trialEndsAt ||
    null;

  // Verify paid subscriptions against Stripe.
  if (subscriptionStatus === "active") {
    const billingSubscriptionId =
      client.billing_subscription_id ||
      client.billingSubscriptionId;

    if (billingSubscriptionId) {
      try {
        const subscription =
          await stripe.subscriptions.retrieve(
            billingSubscriptionId
          );

       if (
  subscription.status === "active" &&
  isValidStripeSubscription(
    subscription,
    client.id,
    isStripeLiveMode
  )
) {
  return session;
}
      } catch (error) {
        console.error(
          "Subscription verification failed:",
          error.message
        );

       const temporaryStripeFailure =
  isTemporaryStripeFailure(error);

        if (temporaryStripeFailure) {
          sendJson(res, 503, {
            error:
              "Billing verification is temporarily unavailable. Please try again shortly.",
            code: "BILLING_SERVICE_UNAVAILABLE",
          });
          return null;
        }
      }
    }
  }

  // Allow customers with valid trials.
  if (hasValidTrial(subscriptionStatus, trialEndsAt)) {
    return session;
  }

  sendJson(res, 402, {
    error: "Subscription required.",
    code: "SUBSCRIPTION_REQUIRED",
  });

  return null;
}


async function handleLogout(req, res) {
  const unsafeMethod = ["POST", "PATCH", "PUT", "DELETE"]
    .includes(req.method);

  if (
    unsafeMethod &&
    getCookie(req, "peak_session") &&
    !isTrustedCsrfOrigin(req)
  ) {
    return sendJson(res, 403, {
      error: "Forbidden: invalid request origin.",
    });
  }
  const sessionId = getCookie(
    req,
    "peak_session"
  );

  if (sessionId) {
    await deleteSession(sessionId);
  }

  const secureCookie =
  process.env.NODE_ENV === "production"
    ? ["Secure"]
    : [];


  res.setHeader(
  "Set-Cookie",
  [
    "peak_session=",
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    ...secureCookie,
    "Max-Age=0",
  ].join("; ")
);

  return sendJson(res, 200, {
    success: true,
  });
}

async function handleAdminGetClientDetails(
  res,
  clientId
) {
  const client =
    await getClientById(clientId);

  if (!client) {
    return sendJson(res, 404, {
      error: "Customer not found.",
    });
  }

  const users =
    await getUsersByClient(clientId);

  const scoringRules =
    await getScoringRulesByClient(clientId);

  return sendJson(res, 200, {
    client: {
      id: clientId,
      name: client.name,
      slug: client.slug,
      industry:
        client.industry || "",
      status:
        client.status || "active",
      plan:
        client.plan || "standard",
      subscriptionStatus:
        client.subscription_status ||
        client.subscriptionStatus ||
        "trial",
    },

    users: users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      status: user.status,
    })),

    scoringRules,
  });
}

function isAuthorizedReminderJob(req) {
  const secret = process.env.CRON_SECRET;

  if (!secret) {
    return false;
  }

  const authorization = req.headers.authorization || "";

  return authorization === `Bearer ${secret}`;
}

const handleLeadConnections = require("../lib/leadConnections").createHandler({
  requireActiveSubscription, readBody, readRawBody: (req, maxBytes) => req.verifiedMetaRaw ? Promise.resolve(req.verifiedMetaRaw) : readRawBody(req, maxBytes), sendJson,
});

const handleSharedMetaWebhook = require("../lib/metaWebhook").createHandler({readRawBody, sendJson, handleLeadConnections});

const handleMetaOAuth = require("../lib/metaOAuth").createHandler({requireActiveSubscription,readBody,sendJson});

const handleTeam = require("../lib/team").createHandler({requireActiveSubscription,readBody,sendJson});

const handleIntake=require('../lib/intake').createHandler({requireActiveSubscription,readBody,readRawBody,sendJson,onWebsiteSubmission:recordWebsiteSubmission});

module.exports = async function handler(req, res) {
  try {
    const url = new URL(
      req.url,
      "http://localhost"
    );
    if(req.method==='GET'&&url.pathname==='/api/site-config'){
      const sessionId=getCookie(req,'peak_session');
      const session=sessionId?await getSession(sessionId):null;
      res.setHeader('Cache-Control','private, no-store');
      return sendJson(res,200,require('../lib/releaseConfig').siteConfig(process.env,session?.clientId));
    }
    if(req.method==='GET'&&url.pathname==='/api/admin/inquiries'){
      const admin=await requirePeakAdmin(req,res);if(!admin)return;
      const clientId=process.env.PEAK_INBOX_CLIENT_ID;
      return sendJson(res,200,{leads:clientId?await getLeadsByClient(clientId):[]});
    }
    if(url.pathname.startsWith('/api/intake/')||url.pathname.startsWith('/api/website-forms/')||url.pathname.endsWith('/intake')) {
      if(await handleIntake(req,res,url))return;
    }
    const ownerAction = (req.method === 'POST' && ['/api/create-billing-portal','/api/create-checkout-session','/api/campaigns'].includes(url.pathname)) ||
      (req.method === 'PATCH' && ['/api/account/company','/api/settings'].includes(url.pathname));
    if(ownerAction) {
      const ownerSession=await requireSession(req,res);if(!ownerSession)return;
      const actor=await getUserById(ownerSession.userId);
      if(!['owner','peak_admin'].includes(actor?.role))return sendJson(res,403,{error:'Only your account owner can change billing, company settings, scoring rules, or campaigns.'});
    }
    if (url.pathname === "/api/team" || url.pathname.startsWith("/api/team/")) {
      if (await handleTeam(req,res,url)) return;
    }
    if (url.pathname === "/api/integrations/meta/callback" || /^\/api\/campaigns\/[^/]+\/meta\//.test(url.pathname)) {
      if (await handleMetaOAuth(req,res,url)) return;
    }
    if (url.pathname === "/api/integrations/meta/webhook") {
      await handleSharedMetaWebhook(req, res, url); return;
    }
    if (url.pathname.startsWith("/api/lead-connections/") || url.pathname.endsWith("/connection")) {
      if (await handleLeadConnections(req, res, url)) return;
    }
        if (
      req.method === "GET" &&
      url.pathname === "/api/cron/follow-up-reminders"
    ) {
      if (!isAuthorizedReminderJob(req)) {
        return sendJson(res, 401, {
          error: "Unauthorized",
        });
      }


      const emailSendingEnabled =
  process.env.ENABLE_FOLLOW_UP_EMAILS === "true";

if (emailSendingEnabled) {
  const result = await runFollowUpReminderJob();
  return sendJson(res, 200, result);
}


      const reminders = await getEligibleClientReminders();
console.log("Follow-up reminder preview:", {
  reminderGroups: reminders.length,
  totalLeads: reminders.reduce(
    (total, reminder) => total + reminder.leads.length,
    0
  ),
});

      return sendJson(res, 200, {
        status: "preview",
        reminderGroups: reminders.length,
        totalLeads: reminders.reduce(
          (total, reminder) => total + reminder.leads.length,
          0
        ),
      });
    }
 async function handleAdminGetClient(
  res,
  clientId
) {
  const client =
    await getClientById(clientId);

  if (!client) {
    return sendJson(res, 404, {
      error: "Customer not found.",
    });
  }

  return sendJson(res, 200, {
    client: {
      id: clientId,
      name: client.name,
      slug: client.slug,
      industry:
        client.industry || "",

      status:
        client.status || "active",

      plan:
        client.plan || "standard",

      subscriptionStatus:
        client.subscription_status ||
        client.subscriptionStatus ||
        "trial",
    },
  });
} 

if (
  req.method === "POST" &&
  url.pathname === "/api/create-checkout-session"
) {
  return handleCreateCheckoutSession(req, res);
}
async function handleUpdateCompany(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  if (!session.clientId) {
    return sendJson(res, 403, {
      error:
        "Peak administrators do not have customer company settings.",
    });
  }

  const input =
    await readBody(req);

  const name =
    cleanText(input.name, 150);

  const industry =
    cleanText(input.industry, 100);

  if (!name) {
    return sendJson(res, 400, {
      error: "Company name is required.",
    });
  }

 const client =
  await repository.updateClientCompany(
    session.clientId,
    {
      name,
      industry,
    }
  );

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }

  return sendJson(res, 200, {
    success: true,

    client: {
      id: client.id,
      name: client.name,
      industry:
        client.industry || "",
    },
  });
}

 async function handleCurrentUser(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  const user =
    await getUserById(session.userId);

  if (!user) {
    return sendJson(res, 401, {
      error: "User account not found.",
    });
  }

  const client =
  user.clientId
    ? await getClientById(user.clientId)
    : null;

 return sendJson(res, 200, {
  user: {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    clientId:
      user.clientId || null,
  },

  client: client
    ? {
        id: client.id,
        name: client.name,
        slug: client.slug,
        industry: client.industry,
      }
    : null,
});
}

async function handleBillingStatus(
  req,
  res
) {
  const session =
    await requireSession(req, res);

  if (!session) return;

  if (!session.clientId) {
    return sendJson(res, 200, {
      subscriptionStatus: "admin",
      billingCustomerId: null,
    });
  }

  const client =
    await getClientById(session.clientId);

  if (!client) {
    return sendJson(res, 404, {
      error: "Client account not found.",
    });
  }
const billingSubscriptionId =
  client.billing_subscription_id ||
  client.billingSubscriptionId ||
  null;

let currentPeriodEnd = null;

if (
  (client.subscription_status ||
    client.subscriptionStatus) === "active" &&
  billingSubscriptionId
) {
  try {
    const subscription =
      await stripe.subscriptions.retrieve(
        billingSubscriptionId
      );

      const periodEnd =
  subscription.current_period_end ||
  subscription.items?.data?.[0]?.current_period_end ||
  null;

if (periodEnd) {
  currentPeriodEnd =
    new Date(periodEnd * 1000).toISOString();
}

  } catch (error) {
    console.error(
      "Unable to load Stripe subscription:",
      error
    );
  }
}
  return sendJson(res, 200, {
    
    subscriptionStatus:
      client.subscription_status ||
      client.subscriptionStatus ||
      "trial",

    billingCustomerId:
      client.billing_customer_id ||
      client.billingCustomerId ||
      null,

    billingSubscriptionId,

cancelAtPeriodEnd:
  client.cancel_at_period_end ??
  client.cancelAtPeriodEnd ??
  false,

currentPeriodEnd,

trialEndsAt:
      client.trial_ends_at ||
      client.trialEndsAt ||
      null,
  });
}

async function handleResetPassword(req, res) {
  const input = await readBody(req);

  const token =
    String(input.token || "").trim();

  const password =
    String(input.password || "");

  if (!token || password.length < 8) {
    return sendJson(res, 400, {
      error:
        "A valid reset token and password are required.",
    });
  }

  const tokenHash =
    crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

const passwordData =
  await hashPassword(password);

const resetSucceeded =
  await resetPasswordWithToken(
    tokenHash,
    passwordData.salt,
    passwordData.hash
  );

if (!resetSucceeded) {
  return sendJson(res, 400, {
    error:
      "This password reset link is invalid or has expired.",
  });
}

  return sendJson(res, 200, {
    success: true,
  });
}

async function handleAdminUpdateClientStatus(
  req,
  res,
  clientId
) {
  const input = await readBody(req);

  const status = cleanText(
    input.status,
    20
  );

  if (
    status !== "active" &&
    status !== "suspended"
  ) {
    return sendJson(res, 400, {
      error:
        "Status must be active or suspended.",
    });
  }
 

  const client =
    await updateClientStatus(
      clientId,
      status
    );

  if (!client) {
    return sendJson(res, 404, {
      error: "Customer not found.",
    });
  }

  return sendJson(res, 200, {
    success: true,

    client: {
      id: clientId,
      name: client.name,
      status:
        client.status || status,
    },
  });
}
    if (req.method === "GET" && url.pathname === "/api/plan") {
      try {
        const price = await stripe.prices.retrieve(process.env.STRIPE_PRICE_ID);
        if (!price.active || !Number.isInteger(price.unit_amount) || !price.recurring) {
          throw new Error("The configured plan is not an active fixed recurring price.");
        }
        const introOffer = await getIntroductoryOffer(stripe, price, { enabled: process.env.STRIPE_INTRO_OFFER_ENABLED === "true" });
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, {
          ...(introOffer ? { introOffer } : {}),
          amount: price.unit_amount,
          currency: price.currency,
          interval: price.recurring.interval,
          intervalCount: price.recurring.interval_count,
          trialDays: 14,
        });
      } catch (error) {
        console.error("Public plan lookup failed:", error.type || "configuration_error");
        return sendJson(res, 503, { error: "Pricing is temporarily unavailable. Please try again shortly." });
      }
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/health"
    ) {
      return sendJson(res, 200, {
        status: "ok",
        service: "peak-lead-platform",
        timestamp: new Date().toISOString(),
      });
    }

   if (
  req.method === "POST" &&
  url.pathname === "/api/leads"
) {
  const session =
   await requireActiveSubscription(req, res);

  if (!session) return;


return handleCreateLead(
  req,
  res,
  session
);
}

if (
  req.method === "POST" &&
  url.pathname === "/api/capture"
) {
  return handleCaptureLead(req, res);
}

if (
  req.method === "PATCH" &&
  url.pathname === "/api/account/company"
) {
  return handleUpdateCompany(
    req,
    res
  );
}

if (
  req.method === "POST" &&
  url.pathname === "/api/create-billing-portal"
) {
  return handleCreateBillingPortal(req, res);
}

if (
  req.method === "GET" &&
  url.pathname === "/api/billing-status"
) {
  return handleBillingStatus(req, res);
}

if (
  req.method === "GET" &&
  url.pathname === "/api/pipeline"
) {
  const session = await requireActiveSubscription(req, res);

  if (!session) return;

  return handlePipeline(req, res, session);
}

    const match = url.pathname.match(
      /^\/api\/leads\/([^/]+)$/
    );

 if (
  req.method === "PATCH" &&
  match
) {
  const session = await requireActiveSubscription(req, res);

  if (!session) return;

  return handleUpdateLead(
    req,
    res,
    match[1],
    session
  );
}   

if (
  req.method === "GET" &&
  url.pathname === "/api/billing-status"
) {
  return handleBillingStatus(req, res);
}

if (
  req.method === "GET" &&
  url.pathname === "/api/settings"
) {
  const session = await requireSession(req, res);

  if (!session) return;

  return handleGetSettings(res, session);
}

if (
  req.method === "GET" &&
  url.pathname === "/api/campaigns"
) {
  const session =
    await requireActiveSubscription(req, res);

  if (!session) return;

  return handleGetCampaigns(
    req,
    res,
    session
  );
}

if (
  req.method === "POST" &&
  url.pathname === "/api/campaigns"
) {
  const session =
    await requireActiveSubscription(req, res);

  if (!session) return;

  return handleCreateCampaign(
    req,
    res,
    session
  );
}

if (
  req.method === "PATCH" &&
  url.pathname === "/api/settings"
) {
  const session = await requireActiveSubscription(req, res);

  if (!session) return;

  return handleUpdateSettings(req, res, session);
}

if (
  req.method === "POST" &&
  url.pathname === "/api/stripe/webhook"
) {
  return handleStripeWebhook(req, res);
}

if (
  req.method === "POST" &&
  url.pathname === "/api/logout"
) {
  return handleLogout(req, res);
}
if (
  req.method === "POST" &&
  url.pathname === "/api/register"
) {
  return handleRegister(req, res);
}
if (
  req.method === "POST" &&
  url.pathname === "/api/login"
) {
  return handleLogin(req, res);
}

if (
  req.method === "GET" &&
  url.pathname === "/api/admin/clients"
) {
  const admin = await requirePeakAdmin(
    req,
    res
  );

  if (!admin) return;

  return handleAdminClients(res);
}


if (
  req.method === "POST" &&
  url.pathname === "/api/forgot-password"
) {
  return handleForgotPassword(req, res);
}


if (
  req.method === "POST" &&
  url.pathname === "/api/admin/clients"
) {
  const admin = await requirePeakAdmin(
    req,
    res
  );

  if (!admin) return;

  return handleAdminCreateClient(
    req,
    res
  );
}
const adminStatusMatch =
  url.pathname.match(
    /^\/api\/admin\/clients\/([^/]+)\/status$/
  );

if (
  req.method === "PATCH" &&
  adminStatusMatch
) {
  const admin =
    await requirePeakAdmin(
      req,
      res
    );

  if (!admin) return;

  return handleAdminUpdateClientStatus(
    req,
    res,
    adminStatusMatch[1]
  );
}
const adminClientMatch =
  url.pathname.match(
    /^\/api\/admin\/clients\/([^/]+)$/
  );

if (
  req.method === "GET" &&
  adminClientMatch
) {
  const admin =
    await requirePeakAdmin(
      req,
      res
    );
  if (!admin) return;

  return handleAdminGetClientDetails(
    res,
    adminClientMatch[1]
  );
  
}
if (
  req.method === "PATCH" &&
  url.pathname === "/api/account/profile"
) {
  return handleUpdateProfile(
    req,
    res
  );
}

if (
  req.method === "POST" &&
  url.pathname === "/api/reset-password"
) {
  return handleResetPassword(req, res);
}

   const adminScoringMatch =
  url.pathname.match(
    /^\/api\/admin\/clients\/([^/]+)\/scoring$/
  );

if (
  req.method === "PATCH" &&
  adminScoringMatch
) {
  const admin =
    await requirePeakAdmin(
      req,
      res
    );

  if (!admin) return;

  return handleAdminUpdateScoringRules(
    req,
    res,
    adminScoringMatch[1]
  );
}
if (
  req.method === "GET" &&
  url.pathname === "/api/me"
) {
  return handleCurrentUser(
    req,
    res
  );
}
    return sendJson(res, 404, {
      error: "Not found.",
    });
  } catch (error) {
    console.error(error);

    return sendJson(res, 500, {
      error: error.message,
    });
  }
};
module.exports.config = {
  api: {
    bodyParser: false,
  },
};
