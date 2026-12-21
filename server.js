const path = require('path');

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

const app = express();

// Middleware pour analyser le JSON (sauf pour le webhook qui nécessite le corps brut)
app.use((req, res, next) => {
  if (req.originalUrl === '/v1/stripe/webhook') {
    next();
  } else {
    express.json()(req, res, next);
  }
});

app.use(cors());

// Base de données temporaire en mémoire (reconstituée automatiquement via le client JavaFX)
const merchantsDB = {};

// -----------------------------------------------------------------------------
// UTILITAIRE : Résoudre l'ID du compte connecté marchand (acct_1...)
// -----------------------------------------------------------------------------
function resoudreStripeAccountId(req) {
  const clientAccountId = req.body?.stripeAccountId || req.query?.stripeAccountId;
  const merchantId =
    req.body?.merchantId ||
    req.query?.merchantId ||
    req.body?.storeCode ||
    req.query?.storeCode;

  if (clientAccountId && String(clientAccountId).trim() !== '') {
    const cleanAccountId = String(clientAccountId).trim();
    if (merchantId) {
      merchantsDB[merchantId] = {
        ...merchantsDB[merchantId],
        stripeAccountId: cleanAccountId
      };
    }
    return cleanAccountId;
  }

  if (merchantId && merchantsDB[merchantId]?.stripeAccountId) {
    return merchantsDB[merchantId].stripeAccountId;
  }

  return null;
}

app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

// -----------------------------------------------------------------------------
// 1. ROUTE : Générer le lien d'onboarding Stripe Connect (POST)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/onboarding-link', async (req, res) => {
  try {
    const merchantId = req.query.merchantId || req.body?.merchantId;
    const clientAccountId = req.query.stripeAccountId || req.body?.stripeAccountId;

    if (!merchantId) {
      return res.status(400).json({ error: 'merchantId est requis' });
    }

    // Priorité absolue à l'ID permanent stocké dans la base SQLite de LintorPos
    let stripeAccountId =
      clientAccountId && String(clientAccountId).trim() !== ''
        ? String(clientAccountId).trim()
        : merchantsDB[merchantId]?.stripeAccountId;

    // A. Création UNIQUEMENT si le marchand n'a jamais eu de compte
    if (!stripeAccountId) {
      const account = await stripe.accounts.create({
        type: 'standard',
        metadata: { merchantId: merchantId }
      });
      stripeAccountId = account.id;
    }

    // Synchronisation du cache mémoire du serveur
    merchantsDB[merchantId] = {
      stripeAccountId: stripeAccountId,
      details_submitted: merchantsDB[merchantId]?.details_submitted || false,
      charges_enabled: merchantsDB[merchantId]?.charges_enabled || false
    };

    // B. Créer le lien d'inscription unique (AccountLink)
    const accountLink = await stripe.accountLinks.create({
      account: stripeAccountId,
      refresh_url: `https://api.lintorpos.com/reconnect?merchantId=${encodeURIComponent(merchantId)}`,
      return_url: `https://api.lintorpos.com/success?merchantId=${encodeURIComponent(merchantId)}`,
      type: 'account_onboarding'
    });

    return res.json({
      success: true,
      stripe_account_id: stripeAccountId,
      onboarding_url: accountLink.url
    });
  } catch (error) {
    console.error('Erreur Onboarding Link:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});

// -----------------------------------------------------------------------------
// 2. ROUTES : Pages HTML de confirmation et de reconnexion onboarding (GET)
// -----------------------------------------------------------------------------
app.get('/success', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="fr">
    <head>
      <meta charset="UTF-8">
      <title>Configuration LintorPos</title>
      <style>
        body { font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background-color: #f4f6f9; }
        .card { background: white; max-width: 480px; margin: 0 auto; padding: 40px; border-radius: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); }
        h1 { color: #2e7d32; margin-bottom: 10px; }
        p { color: #555; line-height: 1.5; }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>Compte Stripe Connecté !</h1>
        <p>Votre compte a été associé avec succès à LintorPos.</p>
        <p>Vous pouvez maintenant fermer cette fenêtre et continuer dans votre application.</p>
      </div>
    </body>
    </html>
  `);
});

app.get('/reconnect', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="fr">
    <head>
      <meta charset="UTF-8">
      <title>Reconnexion Stripe - LintorPos</title>
      <style>
        body { font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background-color: #f4f6f9; }
        .card { background: white; max-width: 480px; margin: 0 auto; padding: 40px; border-radius: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); }
        h1 { color: #d97706; margin-bottom: 10px; }
        p { color: #555; line-height: 1.5; }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>Lien d'inscription expiré</h1>
        <p>Veuillez fermer cette fenêtre et cliquer de nouveau sur <strong>Connecter mon compte Stripe</strong> dans LintorPos pour générer un nouveau lien.</p>
      </div>
    </body>
    </html>
  `);
});

// -----------------------------------------------------------------------------
// 3. ROUTE : Vérifier le statut du compte (GET - Utilisé par JavaFX Polling)
// -----------------------------------------------------------------------------
app.get('/v1/stripe/account-status', async (req, res) => {
  try {
    const { merchantId, stripeAccountId: clientAccountId } = req.query;

    if (!merchantId) {
      return res.status(400).json({ error: 'Le paramètre merchantId est requis.' });
    }

    const stripeAccountId =
      clientAccountId && String(clientAccountId).trim() !== ''
        ? String(clientAccountId).trim()
        : merchantsDB[merchantId]?.stripeAccountId;

    if (!stripeAccountId) {
      return res.json({
        stripe_account_id: null,
        details_submitted: false,
        charges_enabled: false
      });
    }

    let account = await stripe.accounts.retrieve(stripeAccountId);

    // Automatisation : passer les virements de 'manual' à 'daily' dès que le compte est activé
    if (account.charges_enabled && account.settings?.payouts?.schedule?.interval === 'manual') {
      account = await stripe.accounts.update(account.id, {
        settings: {
          payouts: {
            schedule: { interval: 'daily' }
          }
        }
      });
      console.log(`[PAYOUTS] Virements quotidiens automatiques activés pour ${account.id}`);
    }

    // Reconstitution automatique du cache mémoire si le serveur avait redémarré
    merchantsDB[merchantId] = {
      stripeAccountId: account.id,
      details_submitted: account.details_submitted,
      charges_enabled: account.charges_enabled
    };

    return res.json({
      stripe_account_id: account.id,
      details_submitted: account.details_submitted,
      charges_enabled: account.charges_enabled
    });
  } catch (error) {
    console.error('Erreur Account Status:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});
// -----------------------------------------------------------------------------
// 4. ROUTE : Récupérer les lecteurs actifs sur un emplacement (GET)
// -----------------------------------------------------------------------------
app.get('/v1/stripe/terminal/readers', async (req, res) => {
  try {
    const { locationId } = req.query;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!locationId) {
      return res.status(400).json({ error: 'Le paramètre locationId est obligatoire.' });
    }
    if (!stripeAccountId) {
      return res.status(400).json({ error: 'Le stripeAccountId du marchand est requis.' });
    }

    const readers = await stripe.terminal.readers.list(
      {
        location: locationId,
        status: 'online'
      },
      { stripeAccount: stripeAccountId }
    );

    return res.json(readers.data);
  } catch (error) {
    console.error('Erreur Récupération Lecteurs:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});

// -----------------------------------------------------------------------------
// 5. ROUTE UNIFIÉE : Enregistrer un terminal et renvoyer la publishableKey (POST)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/terminal/register-reader', async (req, res) => {
  try {
    const { registrationCode, storeCode, label, address } = req.body;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!registrationCode || !storeCode) {
      return res.status(400).json({ error: 'Le code à 3 mots et le code magasin (storeCode) sont requis.' });
    }
    if (!stripeAccountId) {
      return res.status(400).json({ error: 'Aucun compte Stripe Connect (stripeAccountId) associé à ce magasin.' });
    }

    const stripeOpts = { stripeAccount: stripeAccountId };

    // 1. Chercher si un emplacement Stripe existe déjà sur le COMPTE CONNECTÉ
    const existingLocations = await stripe.terminal.locations.list({ limit: 100 }, stripeOpts);
    let location = existingLocations.data.find(
      loc => loc.metadata && loc.metadata.lintor_store_code === storeCode
    );

    // 2. Créer l'emplacement automatiquement sur le COMPTE CONNECTÉ s'il n'existe pas
    if (!location) {
      const rawPostal = address?.postalCode || address?.postal_code || 'H7C 2T9';
      const cleanPostal = rawPostal.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const finalPostalCode =
        cleanPostal.length === 6
          ? `${cleanPostal.slice(0, 3)}${cleanPostal.slice(3)}`
          : cleanPostal;

      let countryCode = (address?.country || 'CA').toUpperCase().trim();
      if (countryCode.length > 2) {
        countryCode = 'CA';
      }

      location = await stripe.terminal.locations.create(
        {
          display_name: `Magasin ${storeCode}`,
          address: {
            line1: address?.line1 || '3925, rue Merckell',
            city: address?.city || 'Laval',
            state: address?.state || 'QC',
            country: countryCode,
            postal_code: finalPostalCode
          },
          metadata: { lintor_store_code: storeCode }
        },
        stripeOpts
      );
    }

    // 3. Enregistrer le lecteur sur cet emplacement du COMPTE CONNECTÉ
    const reader = await stripe.terminal.readers.create(
      {
        registration_code: registrationCode.trim().toLowerCase(),
        label: label || `Caisse ${storeCode}`,
        location: location.id,
        metadata: {
          lintor_store_code: storeCode
        }
      },
      stripeOpts
    );

    // 4. Récupération de la clé publiable de production
    const pkKey = process.env.STRIPE_PUBLISHABLE_KEY;
    if (!pkKey) {
      return res.status(500).json({ error: 'STRIPE_PUBLISHABLE_KEY manquante sur le serveur.' });
    }

    // 5. Réponse JSON complète envoyée à Java
    return res.status(200).json({
      success: true,
      stripeAccountId: stripeAccountId,
      storeCode: storeCode,
      locationId: location.id,
      readerId: reader.id,
      label: reader.label,
      publishableKey: pkKey
    });
  } catch (error) {
    console.error('Erreur enregistrement terminal:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});
// -----------------------------------------------------------------------------
// CONFIGURATION GLOBALE : Nodemailer (partagée entre Route 6 et Route 14)
// -----------------------------------------------------------------------------
const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 465,
  secure: (Number(process.env.SMTP_PORT) || 465) === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

// -----------------------------------------------------------------------------
// 6. ROUTE : Webhook Stripe (POST)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error(`Erreur de signature Webhook: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // 1. Mise à jour des comptes marchands Stripe Connect
  if (event.type === 'account.updated') {
    const account = event.data.object;
    const merchantId = account.metadata?.merchantId;

    if (merchantId) {
      merchantsDB[merchantId] = {
        stripeAccountId: account.id,
        details_submitted: account.details_submitted,
        charges_enabled: account.charges_enabled
      };
      console.log(
        `[WEBHOOK] Compte marchand ${merchantId} (${account.id}) mis à jour. Charges actives : ${account.charges_enabled}`
      );
    }
  }

  // 2. Paiement de renouvellement de licence complété -> Génération clé + Envoi courriel
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const storeCode = (session.metadata?.store_code || '').trim();
    const customerEmail = session.customer_details?.email || session.customer_email;

    if (!storeCode || !process.env.LINTOR_LICENCE_HMAC_SECRET) {
      console.error('[WEBHOOK] store_code ou LINTOR_LICENCE_HMAC_SECRET manquant.');
      return res.json({ received: true });
    }

    try {
      // Calcul date d'expiration (+1 an) et signature HMAC-SHA256 identique à la Route 13
      const nextYear = new Date();
      nextYear.setFullYear(nextYear.getFullYear() + 1);
      const expiryDate = nextYear.toISOString().split('T')[0];

      const payload = `${storeCode}:${expiryDate}`;
      const signature = crypto
        .createHmac('sha256', process.env.LINTOR_LICENCE_HMAC_SECRET)
        .update(payload)
        .digest('base64url');

      const cleActivation = `${expiryDate}.${signature}`;
      console.log(`[WEBHOOK] Clé générée pour ${storeCode} (expire le ${expiryDate}) : ${cleActivation}`);

      // Envoi du courriel au commerçant via Nodemailer (utilise maintenant le transporter global)
      if (customerEmail && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
        await transporter.sendMail({
          from: `"LintorPos" <${process.env.SMTP_USER}>`,
          to: customerEmail,
          subject: `Votre clé d'activation annuelle LintorPos (${storeCode})`,
          html: `
            <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;">
              <h2 style="color:#16a34a;">Renouvellement de licence confirmé</h2>
              <p>Bonjour,</p>
              <p>Votre paiement pour le magasin <strong>${storeCode}</strong> a bien été confirmé.</p>
              <p>Nouvelle date d'expiration : <strong>${expiryDate}</strong></p>
              <p>Copiez la clé d'activation ci-dessous et collez-la dans votre logiciel <strong>LintorPos</strong> :</p>
              <div style="background:#f3f4f6;padding:14px;border-radius:6px;font-family:monospace;font-size:15px;word-break:break-all;margin:16px 0;">
                <strong>${cleActivation}</strong>
              </div>
              <p style="color:#6b7280;font-size:13px;">Conservez ce courriel dans vos archives. Le code de votre magasin reste inchangé (${storeCode}).</p>
            </div>
          `
        });

        console.log(`[WEBHOOK] Courriel d'activation envoyé avec succès à ${customerEmail}`);
      } else {
        console.warn('[WEBHOOK] Courriel non envoyé : adresse client ou variables SMTP manquantes dans Render.');
      }
    } catch (mailErr) {
      console.error('[WEBHOOK] Erreur lors de l’envoi du courriel :', mailErr.message);
    }
  }

  res.json({ received: true });
});
// -----------------------------------------------------------------------------
// 7. ROUTE : Traitement du paiement sur le terminal (POST)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/terminal/process-payment', async (req, res) => {
  try {
    const { readerId, amount, currency } = req.body;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!readerId || !amount) {
      return res.status(400).json({ error: 'Le readerId et le montant (amount) sont requis.' });
    }
    if (!stripeAccountId) {
      return res.status(400).json({ error: 'Le stripeAccountId du marchand est requis pour encaisser.' });
    }

    const stripeOpts = { stripeAccount: stripeAccountId };
    const normalizedCurrency = (currency || 'cad').toLowerCase();

    // Support dynamique Débit Interac + Carte de crédit pour le Canada
    const paymentMethodTypes =
      normalizedCurrency === 'cad'
        ? ['card_present', 'interac_present']
        : ['card_present'];

    const parsedAmount = parseInt(amount, 10);

    // Prélèvement de 0,05 $ CAD (5 cents) pour LintorPos si le montant >= 0,50 $ CAD
    const applicationFee = parsedAmount >= 50 ? 5 : 0;

    const baseIntentParams = {
      amount: parsedAmount,
      currency: normalizedCurrency,
      capture_method: 'automatic',
      payment_method_options: {
        card_present: {
          request_extended_authorization: true
        }
      },
      ...(applicationFee > 0 && { application_fee_amount: applicationFee })
    };

    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          ...baseIntentParams,
          payment_method_types: paymentMethodTypes
        },
        stripeOpts
      );
    } catch (intentErr) {
      // Repli automatique si la capacité interac_present n'est pas encore active sur ce compte connecté
      if (
        normalizedCurrency === 'cad' &&
        intentErr.message &&
        intentErr.message.includes('interac_present')
      ) {
        console.warn(`[TERMINAL] interac_present non actif sur ${stripeAccountId}, repli sur card_present.`);
        paymentIntent = await stripe.paymentIntents.create(
          {
            ...baseIntentParams,
            payment_method_types: ['card_present']
          },
          stripeOpts
        );
      } else {
        throw intentErr;
      }
    }

    const reader = await stripe.terminal.readers.processPaymentIntent(
      readerId,
      { payment_intent: paymentIntent.id },
      stripeOpts
    );

    return res.json({
      success: true,
      stripeAccountId: stripeAccountId,
      readerId: reader.id,
      paymentIntentId: paymentIntent.id,
      paymentMethodTypes: paymentIntent.payment_method_types,
      applicationFeeCents: applicationFee,
      status: reader.action ? reader.action.status : 'in_progress'
    });
  } catch (error) {
    console.error('Erreur traitement paiement terminal:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});
// -----------------------------------------------------------------------------
// 8. ROUTE : Simulation de présentation de carte (POST - Mode Test uniquement)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/terminal/simulate-payment', async (req, res) => {
  try {
    const { readerId } = req.body;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!readerId) {
      return res.status(400).json({ error: 'Le readerId est requis.' });
    }

    const headers = {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    };

    if (stripeAccountId) {
      headers['Stripe-Account'] = stripeAccountId;
    }

    const stripeResponse = await fetch(
      `https://api.stripe.com/v1/test_helpers/terminal/readers/${readerId}/present_payment_method`,
      {
        method: 'POST',
        headers: headers
      }
    );

    const data = await stripeResponse.json();

    if (!stripeResponse.ok) {
      return res
        .status(stripeResponse.status)
        .json({ error: data.error ? data.error.message : 'Erreur simulation Stripe' });
    }

    return res.json({ success: true, reader: data });
  } catch (error) {
    console.error('Erreur simulation paiement:', error);
    return res.status(500).json({ error: error.message });
  }
});

// -----------------------------------------------------------------------------
// 9. ROUTE : Vérifier le statut d'un paiement sur le lecteur (GET)
// -----------------------------------------------------------------------------
app.get('/v1/stripe/terminal/payment-status', async (req, res) => {
  try {
    const { readerId, paymentIntentId } = req.query;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!readerId || !paymentIntentId || !stripeAccountId) {
      return res.status(400).json({ error: 'readerId, paymentIntentId et stripeAccountId sont requis.' });
    }

    const stripeOpts = { stripeAccount: stripeAccountId };

    // .retrieve() exige {} en 2e argument et { stripeAccount } en 3e argument
    const reader = await stripe.terminal.readers.retrieve(readerId, {}, stripeOpts);

    let activePiId = null;
    if (reader.action) {
      if (reader.action.process_payment_intent) {
        activePiId = reader.action.process_payment_intent.payment_intent;
      } else if (reader.action.collect_payment_method) {
        activePiId = reader.action.collect_payment_method.payment_intent;
      }
    }

    const piIdToCheck = activePiId || paymentIntentId;
    const paymentIntent = await stripe.paymentIntents.retrieve(piIdToCheck, {}, stripeOpts);

    return res.json({
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status,
      hasError: paymentIntent.status === 'requires_payment_method' && paymentIntent.last_payment_error != null
    });
  } catch (error) {
    console.error('Erreur vérification statut paiement:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});
// -----------------------------------------------------------------------------
// 10. ROUTE : Rembourser un paiement Terminal (Crédit API ou Interac Lecteur)
// -----------------------------------------------------------------------------
app.post('/v1/stripe/terminal/refund-payment', async (req, res) => {
  try {
    const { paymentIntentId, readerId, amount, refundApplicationFee } = req.body;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!paymentIntentId) {
      return res.status(400).json({ error: 'Le paymentIntentId est requis pour le remboursement.' });
    }
    if (!stripeAccountId) {
      return res.status(400).json({ error: 'Le stripeAccountId du marchand est requis.' });
    }

    const stripeOpts = { stripeAccount: stripeAccountId };

    // 1. Récupérer le PaymentIntent avec latest_charge pour identifier le type de carte et la ristourne
    const paymentIntent = await stripe.paymentIntents.retrieve(
      paymentIntentId,
      { expand: ['latest_charge'] },
      stripeOpts
    );

    if (paymentIntent.status !== 'succeeded') {
      return res.status(400).json({
        error: `Impossible de rembourser ce paiement (statut actuel : ${paymentIntent.status}).`
      });
    }

    const charge = paymentIntent.latest_charge;
    const paymentMethodType = charge?.payment_method_details?.type || 'card_present';
    const hasApplicationFee = charge && charge.application_fee != null;
    const shouldRefundFee = Boolean(hasApplicationFee && refundApplicationFee !== false);
    const refundAmount = amount && parseInt(amount, 10) > 0 ? parseInt(amount, 10) : paymentIntent.amount;

    // CAS A : Paiement Débit Interac -> Présentation physique obligatoire sur le BBPOS WisePOS E
    if (paymentMethodType === 'interac_present') {
      if (!readerId) {
        return res.status(400).json({
          error: 'Le readerId du terminal est requis pour un remboursement Débit Interac.'
        });
      }

      const reader = await stripe.terminal.readers.refundPayment(
        readerId,
        {
          payment_intent: paymentIntentId,
          amount: refundAmount,
          refund_application_fee: shouldRefundFee
        },
        stripeOpts
      );

      return res.json({
        success: true,
        requiresTerminalAction: true,
        paymentMethodType: 'interac_present',
        readerId: reader.id,
        paymentIntentId: paymentIntent.id,
        amountRefundedCents: refundAmount,
        applicationFeeRefunded: shouldRefundFee,
        status: reader.action ? reader.action.status : 'in_progress'
      });
    }

    // CAS B : Paiement Carte de Crédit -> Remboursement serveur direct sans lecteur
    const refundParams = {
      payment_intent: paymentIntentId,
      amount: refundAmount
    };
    if (shouldRefundFee) {
      refundParams.refund_application_fee = true;
    }

    const refund = await stripe.refunds.create(refundParams, stripeOpts);

    return res.json({
      success: true,
      requiresTerminalAction: false,
      paymentMethodType: paymentMethodType,
      refundId: refund.id,
      paymentIntentId: paymentIntent.id,
      amountRefundedCents: refund.amount,
      applicationFeeRefunded: shouldRefundFee,
      status: refund.status
    });
  } catch (error) {
    console.error('Erreur remboursement Stripe Terminal:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});

// -----------------------------------------------------------------------------
// 10.1 ROUTE : Vérifier le statut d'un remboursement Interac sur le lecteur (GET)
// -----------------------------------------------------------------------------
app.get('/v1/stripe/terminal/refund-status', async (req, res) => {
  try {
    const { readerId } = req.query;
    const stripeAccountId = resoudreStripeAccountId(req);

    if (!readerId || !stripeAccountId) {
      return res.status(400).json({ error: 'readerId et stripeAccountId sont requis.' });
    }

    const reader = await stripe.terminal.readers.retrieve(readerId, {}, { stripeAccount: stripeAccountId });
    const action = reader.action;

    if (!action || action.type !== 'refund_payment') {
      return res.json({ status: 'unknown' });
    }

    return res.json({
      status: action.status, // 'in_progress', 'succeeded', ou 'failed'
      refundId: action.refund_payment?.refund || null,
      failureMessage: action.failure_message || null
    });
  } catch (error) {
    console.error('Erreur statut remboursement terminal:', error);
    return res.status(500).json({ error: error.raw ? error.raw.message : error.message });
  }
});
// =========================================================================
// 11. RÉCUPÉRER LE TARIF DE LICENCE DEPUIS LE CATALOGUE STRIPE
// =========================================================================
app.get('/v1/licence/price', async (req, res) => {
    try {
        const priceId = process.env.LINTORPOS_LICENCE_PRICE_ID;
        if (!priceId) {
            return res.status(500).json({ error: 'LINTORPOS_LICENCE_PRICE_ID non configuré sur Render' });
        }

        const price = await stripe.prices.retrieve(priceId);

        res.json({
            priceId: price.id,
            amount: price.unit_amount / 100, // Ex: 300.00
            currency: price.currency.toUpperCase() // "CAD"
        });
    } catch (error) {
        console.error('[Route 11 - Stripe Price] Erreur :', error.message);
        res.status(500).json({ error: 'Impossible de récupérer le tarif depuis Stripe' });
    }
});
// =========================================================================
// 12. CRÉER UNE SESSION STRIPE CHECKOUT POUR LE RENOUVELLEMENT DE LICENCE
// =========================================================================
app.post('/v1/licence/create-checkout-session', async (req, res) => {
    try {
        const { storeCode } = req.body;
        const priceId = process.env.LINTORPOS_LICENCE_PRICE_ID;

        if (!storeCode) {
            return res.status(400).json({ error: 'storeCode requis' });
        }
        if (!priceId) {
            return res.status(500).json({ error: 'LINTORPOS_LICENCE_PRICE_ID non configuré sur Render' });
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            mode: 'payment',
            line_items: [
                {
                    price: priceId,
                    quantity: 1,
                },
            ],
            metadata: {
                store_code: storeCode
            },
            success_url: `https://api.lintorpos.com/v1/licence/success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `https://lintorpos.com`
        });

        res.json({ url: session.url });
    } catch (error) {
        console.error('[Route 12 - Stripe Checkout] Erreur :', error.message);
        res.status(500).json({ error: error.message });
    }
});
// =========================================================================
// 13. PAGE DE CONFIRMATION ET AFFICHAGE DE LA CLÉ D'ACTIVATION
// =========================================================================
const crypto = require('crypto');

app.get('/v1/licence/success', async (req, res) => {
    try {
        const sessionId = req.query.session_id;
        if (!sessionId) return res.status(400).send('Session manquante.');

        if (!process.env.LINTOR_LICENCE_HMAC_SECRET) {
            throw new Error('Variable LINTOR_LICENCE_HMAC_SECRET manquante dans Render.');
        }

        const session = await stripe.checkout.sessions.retrieve(sessionId);
        if (session.payment_status !== 'paid') {
            return res.status(403).send('Paiement non confirmé.');
        }

        // Le code magasin reste inchangé (ex. LTR-2026-7024B)
        const storeCode = (session.metadata?.store_code || '').trim();
        if (!storeCode) {
            return res.status(400).send('Code magasin introuvable dans la session Stripe.');
        }

        // Calcul de la nouvelle date d'expiration (+1 an au format YYYY-MM-DD)
        const nextYear = new Date();
        nextYear.setFullYear(nextYear.getFullYear() + 1);
        const expiryDate = nextYear.toISOString().split('T')[0];

        // Signature HMAC-SHA256 de "LTR-2026-7024B:YYYY-MM-DD" identique à genererHmac(...) en Java
        const payload = `${storeCode}:${expiryDate}`;
        const signature = crypto
            .createHmac('sha256', process.env.LINTOR_LICENCE_HMAC_SECRET)
            .update(payload)
            .digest('base64url');

        // Clé d'activation finale au format YYYY-MM-DD.SIGNATURE_HMAC
        const cleActivation = `${expiryDate}.${signature}`;

        res.send(`
            <html><body style="font-family:sans-serif;text-align:center;padding:50px;">
                <h2 style="color:#16a34a;">Paiement confirmé pour ${storeCode}</h2>
                <p>Nouvelle date d'expiration : <strong>${expiryDate}</strong></p>
                <p>Copiez votre clé d'activation et collez-la dans LintorPos :</p>
                <textarea rows="3" cols="60" readonly onclick="this.select()">${cleActivation}</textarea>
            </body></html>
        `);
    } catch (err) {
        console.error('[Route 13] Erreur :', err.message);
        res.status(500).send('Erreur lors de la génération de la clé.');
    }
});
//************************************************************************
// 14. Route d'administration pour générer et envoyer une clé manuellement
// (comptant, virement Interac, chèque ou clé provisoire de 15 jours)
//************************************************************************
app.post('/v1/admin/licence/generate-manual', async (req, res) => {
  try {
    // 1. Vérifier la clé d'administration
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || adminKey !== process.env.ADMIN_API_KEY) {
      return res.status(401).json({ error: 'Non autorisé : clé admin invalide.' });
    }

    // 2. Récupérer et valider les paramètres
    const { storeCode, customerEmail, expiryDate, days } = req.body;
    if (!storeCode || !customerEmail) {
      return res.status(400).json({ error: 'storeCode et customerEmail sont requis.' });
    }

    const cleanStoreCode = storeCode.trim();
    const cleanEmail = customerEmail.trim();

    // 3. Calculer la date d'expiration (format YYYY-MM-DD)
    let finalExpiry;
    if (expiryDate) {
      // Date exacte fournie (ex: "2027-01-01")
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate.trim())) {
        return res.status(400).json({ error: 'expiryDate doit être au format YYYY-MM-DD.' });
      }
      finalExpiry = expiryDate.trim();
    } else if (days && Number.isInteger(Number(days)) && Number(days) > 0) {
      // Nombre de jours (ex: 15 pour un chèque en attente)
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + Number(days));
      finalExpiry = d.toISOString().split('T')[0];
    } else {
      // Par défaut : +1 an
      const d = new Date();
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      finalExpiry = d.toISOString().split('T')[0];
    }

    // 4. Générer la clé HMAC-SHA256 alignée avec LintorPos (JavaFX)
    const secret = process.env.LINTOR_LICENCE_HMAC_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'LINTOR_LICENCE_HMAC_SECRET manquant sur Render.' });
    }

    const data = `${cleanStoreCode}:${finalExpiry}`;
    const signature = crypto
      .createHmac('sha256', secret)
      .update(data)
      .digest('base64url');
    const activationKey = `${finalExpiry}.${signature}`;

    // 5. Envoyer le courriel avec ton transporter nodemailer existant
    await transporter.sendMail({
      from: `"LintorPos - Licences" <${process.env.SMTP_USER || 'lintorpos@gmail.com'}>`,
      to: cleanEmail,
      subject: `Votre clé d'activation LintorPos — ${cleanStoreCode}`,
      text:
        `Bonjour,\n\n` +
        `Voici votre clé d'activation pour LintorPos (${cleanStoreCode}) :\n\n` +
        `${activationKey}\n\n` +
        `Date d'expiration : ${finalExpiry}\n\n` +
        `Pour l'activer, ouvrez LintorPos, collez cette clé dans la fenêtre d'activation et validez.\n\n` +
        `Merci,\nL'équipe System Lintor`,
      html:
        `<div style="font-family: Arial, sans-serif; line-height: 1.5; color: #222;">` +
        `<h2>Votre clé d'activation LintorPos</h2>` +
        `<p>Magasin : <strong>${cleanStoreCode}</strong></p>` +
        `<p>Date d'expiration : <strong>${finalExpiry}</strong></p>` +
        `<p style="padding: 12px; background: #f4f4f4; border-radius: 6px; font-family: monospace; font-size: 14px; word-break: break-all;">` +
        `${activationKey}</p>` +
        `<p>Pour l'activer, ouvrez <strong>LintorPos</strong>, collez cette clé dans la fenêtre d'activation et validez.</p>` +
        `<p>Merci,<br>L'équipe System Lintor</p>` +
        `</div>`
    });

    console.log(`[ADMIN] Clé générée et envoyée à ${cleanEmail} pour ${cleanStoreCode} (exp: ${finalExpiry})`);

    return res.json({
      success: true,
      storeCode: cleanStoreCode,
      customerEmail: cleanEmail,
      expiryDate: finalExpiry,
      activationKey
    });
  } catch (err) {
    console.error('[ADMIN] Erreur generate-manual:', err);
    return res.status(500).json({ error: err.message });
  }
});
//******************************************************************************
//15.Route sécurisée pour le générateur de licences (HTTP Basic Auth)
//******************************************************************************
// Route sécurisée pour le générateur de licences (HTTP Basic Auth)
app.get('/admin-licences', (req, res) => {
  const adminPassword = process.env.ADMIN_LICENCE_PASSWORD;

  if (!adminPassword) {
    return res.status(500).send('Erreur serveur : ADMIN_LICENCE_PASSWORD non configuré sur Render.');
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="LintorPos Admin Licences"');
    return res.status(401).send('Authentification requise.');
  }

  const base64Credentials = authHeader.split(' ')[1];
  const credentials = Buffer.from(base64Credentials, 'base64').toString('utf8');
  const [username, password] = credentials.split(':');

  if (username === 'admin' && password === adminPassword) {
    return res.sendFile(path.join(__dirname, 'private', 'admin-licences.html'));
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="LintorPos Admin Licences"');
  return res.status(401).send('Identifiants invalides.');
});
// -----------------------------------------------------------------------------
// DÉMARRAGE DU SERVEUR
// -----------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Serveur LintorPos démarré sur le port ${PORT}`);
});
