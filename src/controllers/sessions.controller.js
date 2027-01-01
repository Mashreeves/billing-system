import { config } from '../config/index.js';
import { asyncHandler } from '../lib/errors.js';
import { setPortalAccessCookie } from '../lib/portalToken.js';
import { sessionService as defaultSessionService } from '../services/session.service.js';

export function createSessionsController(
  sessionService = defaultSessionService,
  { authConfig = config.auth } = {},
) {
  const getCurrentSession = asyncHandler(async (req, res) => {
    const session = await sessionService.getCurrentSessionByMac(req.query.mac);

    res.status(200).json({
      data: session,
    });
  });

  const reconnectSession = asyncHandler(async (req, res) => {
    const reconnected = await sessionService.reconnectSession(req.body);

    const mac = reconnected.macAddress || req.body.mac || req.body.macAddress;
    if (
      reconnected.credentialsVerified === true &&
      mac &&
      (reconnected.sessionId || reconnected.id || reconnected.transactionId)
    ) {
      setPortalAccessCookie(req, res, {
        macAddress: mac,
        sessionId: reconnected.sessionId || reconnected.id || null,
        transactionId: reconnected.transactionId || null,
        authConfig,
      });
    }

    const statusCode =
      reconnected.status === 'PROVISIONING' || reconnected.outcome === 'PROVISIONING' ? 202 : 200;
    res.status(statusCode).json({
      data: reconnected,
    });
  });

  const requestDeviceSwitch = asyncHandler(async (req, res) => {
    const challenge = await sessionService.requestDeviceSwitch(req.body);
    res.status(200).json({ data: challenge });
  });

  const verifyDeviceSwitch = asyncHandler(async (req, res) => {
    const switched = await sessionService.verifyDeviceSwitch(req.body);

    const mac = switched.macAddress || req.body.macAddress || req.body.mac;
    if (mac && (switched.sessionId || switched.id || switched.transactionId)) {
      setPortalAccessCookie(req, res, {
        macAddress: mac,
        sessionId: switched.sessionId || switched.id || null,
        transactionId: switched.transactionId || null,
        authConfig,
      });
    }

    const statusCode = switched.status === 'PROVISIONING' ? 202 : 200;
    res.status(statusCode).json({ data: switched });
  });

  return {
    getCurrentSession,
    reconnectSession,
    requestDeviceSwitch,
    verifyDeviceSwitch,
  };
}
