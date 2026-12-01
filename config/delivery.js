// Delivery pricing and rules, decided on the SERVER (the storefront only
// displays them). Keep in sync with the storefront's lib/store-config.ts and
// lib/delivery-data.ts — if you add or rename an area, update both.

const DELIVERY_FEE = 100; // KES — door delivery, every area
const PICKUP_FEE = 0; // KES — collecting from a pickup station

// Cash on delivery is limited to orders up to this total (KES).
// Must equal maxOrder of the "cod" entry in the storefront's PAYMENT_OPTIONS.
const COD_MAX_ORDER = 20000;

const DOOR_AREA_IDS = [
  "lornah-kiplagat",
  "kerio-view",
  "st-patricks",
  "kechei",
  "runix",
  "kiprun",
  "jc",
  "iten-town",
];

// Pickup stations, by area id. The address saved on a pickup order comes from
// here, not from the browser.
const PICKUP_STATIONS = {
  "sporttechies-pickup": {
    name: "SportTechies Innovations Pickup Station",
    description: "Opp. Iten Police Station, Next to Tirop's Angels",
  },
};

const isPickupArea = (areaId) =>
  Object.prototype.hasOwnProperty.call(PICKUP_STATIONS, areaId);

const isDoorArea = (areaId) => DOOR_AREA_IDS.includes(areaId);

const getPickupAddress = (areaId) => {
  const station = PICKUP_STATIONS[areaId];
  return `Pickup: ${station.name} - ${station.description}`;
};

module.exports = {
  DELIVERY_FEE,
  PICKUP_FEE,
  COD_MAX_ORDER,
  isPickupArea,
  isDoorArea,
  getPickupAddress,
};
