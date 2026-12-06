const logger = require("../utils/logger");
import specialtyService from "../services/specialtyServices";
import { clearCachePattern } from "../utils/redis";

let createSpecialty = async (req, res) => {
  try {
    let infor = await specialtyService.createSpecialty(req.body);
    if (infor && infor.errCode === 0) {
      await clearCachePattern("cache:/api/get-specialty*");
      await clearCachePattern("cache:/api/get-detail-specialty*");
    }
    return res.status(200).json(infor);
  } catch (e) {
    logger.info(e);
    return res.status(200).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};
let getAllSpecialty = async (req, res) => {
  try {
    let infor = await specialtyService.getAllSpecialty(req.query.lang);
    return res.status(200).json(infor);
  } catch (e) {
    logger.info(e);
    return res.status(200).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};

let getDetailSpecialtyById = async (req, res) => {
  try {
    let infor = await specialtyService.getDetailSpecialtyById(
      req.query.id,
      req.query.location,
      req.query.lang
    );
    return res.status(200).json(infor);
  } catch (e) {
    logger.info(e);
    return res.status(200).json({
      errCode: -1,
      errMessage: "Error from the server",
    });
  }
};
module.exports = {
  createSpecialty: createSpecialty,
  getAllSpecialty: getAllSpecialty,
  getDetailSpecialtyById: getDetailSpecialtyById,
};
