import { asyncHandler } from '../lib/errors.js';
import { sessionService as defaultSessionService } from '../services/session.service.js';

export function createSessionsController(sessionService = defaultSessionService) {
  const getCurrentSession = asyncHandler(async (req, res) => {
    const session = await sessionService.getCurrentSessionByMac(req.query.mac);

    res.status(200).json({
      data: session,
    });
  });

  const reconnectSession = asyncHandler(async (req, res) => {
    const reconnected = await sessionService.reconnectSession(req.body);

    const statusCode = reconnected.status === 'PROVISIONING' ? 202 : 200;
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
