const hospitalService = require("../services/hospitalService");

const fail = (res) => res.status(200).json({ errCode: -1, errMessage: "Error from the server" });

const getHospital = async (req, res) => {
  try {
    return res.status(200).json(await hospitalService.getHospital(req.query.lang));
  } catch (e) {
    return fail(res);
  }
};

const saveHospital = async (req, res) => {
  try {
    return res.status(200).json(await hospitalService.saveHospital(req.body));
  } catch (e) {
    return fail(res);
  }
};

module.exports = { getHospital, saveHospital };
