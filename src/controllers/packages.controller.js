import { asyncHandler } from '../lib/errors.js';
import { packagesService as defaultPackagesService } from '../services/packages.service.js';

export function createPackagesController(packagesService = defaultPackagesService) {
  const listPackages = asyncHandler(async (req, res) => {
    const packages = await packagesService.listActivePackages({ code: req.query.code });

    res.status(200).json({
      data: packages,
      meta: {
        count: packages.length,
      },
    });
  });

  return { listPackages };
}
