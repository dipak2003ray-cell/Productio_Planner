/**
 * Section 16.2 & Decision D63: Operator Screen multi-language translations (en, hi, bn).
 * Missing keys automatically fall back to English.
 * Messages from the API are mapped via error.code (Appendix F.16).
 */

export type OperatorLang = 'en' | 'hi' | 'bn';

export interface FloorStrings {
  title: string;
  today: string;
  nextShift: string;
  refresh: string;
  loading: string;
  languageLabel: string;
  statuses: Record<string, string>;
  noEmployeeLinked: string;
  noJobsToday: string;
  noJobsNextShift: string;
  order: string;
  customer: string;
  item: string;
  qty: string;
  batch: string;
  planned: string;
  coWorkers: string;
  materialReady: string;
  waitingForMaterial: string;
  materialExpected: string;
  start: string;
  pause: string;
  resume: string;
  updateQty: string;
  complete: string;
  reportProblem: string;
  doneAt: string;
  cancel: string;
  save: string;
  send: string;
  pauseTitle: string;
  pauseReasonLabel: string;
  pauseReasons: Record<string, string>;
  updateQtyTitle: string;
  qtyDoneSoFar: string;
  qtyScrapLabel: string;
  noteOptional: string;
  completeTitle: string;
  qtyDoneLabel: string;
  shortWarning: string;
  completeShortBtn: string;
  confirmShortPrompt: string; // expects {short}
  problemTitle: string;
  problemTypeLabel: string;
  problemTypes: Record<string, string>;
  machineStoppedLabel: string;
  networkBanner: string;
  retry: string;
  stepCompletedNext: string; // expects {nextOp}, {machine}
  stepCompletedFinal: string;
  opStartedToast: string;
  opPausedToast: string;
  opResumedToast: string;
  qtyUpdatedToast: string;
  problemSentToast: string;
  previousNotFinished: string;
  waitingForUnits: string; // expects {n}, {step}
  apiErrors: Record<string, string>;
}

const EN: FloorStrings = {
  title: 'My Jobs',
  today: 'Today',
  nextShift: 'Next shift',
  refresh: 'Refresh',
  loading: 'Loading...',
  languageLabel: 'Language',
  statuses: {
    Scheduled: 'Scheduled',
    Ready: 'Ready',
    Running: 'Running',
    Paused: 'Paused',
    Completed: 'Completed',
  },
  noEmployeeLinked: 'Your account is not linked to an employee profile. Contact an Admin.',
  noJobsToday: 'No operations assigned for today.',
  noJobsNextShift: 'No operations assigned for the next shift.',
  order: 'Order',
  customer: 'Customer',
  item: 'Item',
  qty: 'Quantity',
  batch: 'Batch',
  planned: 'Planned',
  coWorkers: 'Co-workers',
  materialReady: 'Material ready',
  waitingForMaterial: 'Waiting for material',
  materialExpected: 'Material expected',
  start: 'Start',
  pause: 'Pause',
  resume: 'Resume',
  updateQty: 'Update quantity',
  complete: 'Complete',
  reportProblem: 'Report problem',
  doneAt: 'Done at',
  cancel: 'Cancel',
  save: 'Save',
  send: 'Send',
  pauseTitle: 'Pause operation',
  pauseReasonLabel: 'Reason',
  pauseReasons: {
    Breakdown: 'Breakdown',
    'No material': 'No material',
    'Tool change': 'Tool change',
    Break: 'Break',
    'Waiting for operator': 'Waiting for operator',
    'Quality check': 'Quality check',
    Other: 'Other',
  },
  updateQtyTitle: 'Update quantity',
  qtyDoneSoFar: 'Quantity done so far',
  qtyScrapLabel: 'Scrap quantity',
  noteOptional: 'Note (optional)',
  completeTitle: 'Complete step',
  qtyDoneLabel: 'Quantity done',
  shortWarning: 'Less than the planned quantity. The rest will stay open.',
  completeShortBtn: 'Complete with this quantity',
  confirmShortPrompt: 'Close this step with {short} short?',
  problemTitle: 'Report problem',
  problemTypeLabel: 'Problem type',
  problemTypes: {
    'Machine breakdown': 'Machine breakdown',
    'Material missing': 'Material missing',
    'Quality issue': 'Quality issue',
    'Need help': 'Need help',
  },
  machineStoppedLabel: 'Machine is stopped',
  networkBanner: 'No connection. Your last action was not saved.',
  retry: 'Retry',
  stepCompletedNext: 'Step completed. Next: {nextOp} on {machine}.',
  stepCompletedFinal: 'Step completed. Final step ready for despatch.',
  opStartedToast: 'Operation started.',
  opPausedToast: 'Operation paused.',
  opResumedToast: 'Operation resumed.',
  qtyUpdatedToast: 'Quantity updated.',
  problemSentToast: 'Problem reported to Supervisor and Planner.',
  previousNotFinished: 'Previous step not finished',
  waitingForUnits: 'Waiting for {n} units from {step}',
  apiErrors: {
    waiting_for_material: 'Waiting for material',
    predecessor_incomplete: 'Previous step not finished',
    transfer_lot_waiting: 'Previous transfer lot is not ready yet.',
    available_input_exceeded: 'Cannot exceed the units arrived from the previous step.',
    invalid_qty: 'Enter a valid quantity.',
    invalid_status: 'This action is not allowed in the current step status.',
    forbidden: 'You do not have access.',
    version_conflict: 'This record changed. Refresh and try again.',
  },
};

const HI: FloorStrings = {
  title: 'मेरे कार्य',
  today: 'आज',
  nextShift: 'अगली शिफ्ट',
  refresh: 'रीफ़्रेश करें',
  loading: 'लोड हो रहा है...',
  languageLabel: 'भाषा',
  statuses: {
    Scheduled: 'निर्धारित',
    Ready: 'तैयार',
    Running: 'चालू',
    Paused: 'रुका हुआ',
    Completed: 'पूरा हुआ',
  },
  noEmployeeLinked: 'आपका खाता किसी कर्मचारी से जुड़ा नहीं है। एडमिन से संपर्क करें।',
  noJobsToday: 'आज के लिए कोई कार्य आवंटित नहीं है।',
  noJobsNextShift: 'अगली शिफ्ट के लिए कोई कार्य आवंटित नहीं है।',
  order: 'ऑर्डर',
  customer: 'ग्राहक',
  item: 'आइटम',
  qty: 'मात्रा',
  batch: 'बैच',
  planned: 'नियोजित समय',
  coWorkers: 'सहकर्मी',
  materialReady: 'सामग्री तैयार है',
  waitingForMaterial: 'सामग्री की प्रतीक्षा',
  materialExpected: 'सामग्री अपेक्षित',
  start: 'शुरू करें',
  pause: 'रोकें',
  resume: 'फिर शुरू करें',
  updateQty: 'मात्रा अपडेट करें',
  complete: 'पूरा करें',
  reportProblem: 'समस्या बताएं',
  doneAt: 'पूरा हुआ',
  cancel: 'रद्द करें',
  save: 'सहेजें',
  send: 'भेजें',
  pauseTitle: 'कार्य रोकें',
  pauseReasonLabel: 'कारण',
  pauseReasons: {
    Breakdown: 'मशीन खराब',
    'No material': 'सामग्री नहीं है',
    'Tool change': 'टूल बदलना',
    Break: 'विराम',
    'Waiting for operator': 'ऑपरेटर की प्रतीक्षा',
    'Quality check': 'गुणवत्ता जांच',
    Other: 'अन्य',
  },
  updateQtyTitle: 'मात्रा अपडेट करें',
  qtyDoneSoFar: 'अब तक पूरी हुई मात्रा',
  qtyScrapLabel: 'खराब (स्क्रैप) मात्रा',
  noteOptional: 'नोट (वैकल्पिक)',
  completeTitle: 'चरण पूरा करें',
  qtyDoneLabel: 'पूरी हुई मात्रा',
  shortWarning: 'नियोजित मात्रा से कम है। शेष मात्रा खुली रहेगी।',
  completeShortBtn: 'इसी मात्रा के साथ पूरा करें',
  confirmShortPrompt: 'क्या {short} कम मात्रा के साथ यह चरण बंद करें?',
  problemTitle: 'समस्या रिपोर्ट करें',
  problemTypeLabel: 'समस्या का प्रकार',
  problemTypes: {
    'Machine breakdown': 'मशीन खराब',
    'Material missing': 'सामग्री उपलब्ध नहीं',
    'Quality issue': 'गुणवत्ता समस्या',
    'Need help': 'सहायता चाहिए',
  },
  machineStoppedLabel: 'मशीन बंद है',
  networkBanner: 'कनेक्शन नहीं है। आपका अंतिम कार्य सहेजा नहीं गया।',
  retry: 'पुनः प्रयास करें',
  stepCompletedNext: 'चरण पूरा हुआ। अगला: {nextOp} ({machine})।',
  stepCompletedFinal: 'चरण पूरा हुआ। अंतिम चरण डिस्पैच के लिए तैयार है।',
  opStartedToast: 'कार्य शुरू हो गया।',
  opPausedToast: 'कार्य रोका गया।',
  opResumedToast: 'कार्य फिर से शुरू हुआ।',
  qtyUpdatedToast: 'मात्रा अपडेट हो गई।',
  problemSentToast: 'सुपरवाइज़र और प्लानर को समस्या भेज दी गई।',
  previousNotFinished: 'पिछला चरण अभी पूरा नहीं हुआ है',
  waitingForUnits: '{step} से {n} इकाइयों की प्रतीक्षा',
  apiErrors: {
    waiting_for_material: 'सामग्री की प्रतीक्षा',
    predecessor_incomplete: 'पिछला चरण अभी पूरा नहीं हुआ है',
    transfer_lot_waiting: 'पिछले चरण से अगली खेप अभी तैयार नहीं है।',
    available_input_exceeded: 'पिछले चरण से प्राप्त इकाइयों से अधिक मात्रा दर्ज नहीं की जा सकती।',
    invalid_qty: 'कृपया सही मात्रा दर्ज करें।',
    invalid_status: 'वर्तमान स्थिति में यह कार्य संभव नहीं है।',
    forbidden: 'आपको इस कार्य की अनुमति नहीं है।',
    version_conflict: 'रिकॉर्ड बदल गया है। रीफ़्रेश करके फिर प्रयास करें।',
  },
};

const BN: FloorStrings = {
  title: 'আমার কাজ',
  today: 'আজ',
  nextShift: 'পরবর্তী শিফট',
  refresh: 'রিফ্রেশ করুন',
  loading: 'লোড হচ্ছে...',
  languageLabel: 'ভাষা',
  statuses: {
    Scheduled: 'নির্ধারিত',
    Ready: 'প্রস্তুত',
    Running: 'চলছে',
    Paused: 'বিরতিতে',
    Completed: 'সম্পন্ন',
  },
  noEmployeeLinked: 'আপনার অ্যাকাউন্ট কোনো কর্মচারীর সাথে যুক্ত নয়। অ্যাডমিনের সাথে যোগাযোগ করুন।',
  noJobsToday: 'আজকের জন্য কোনো কাজ নির্ধারিত নেই।',
  noJobsNextShift: 'পরবর্তী শিফটের জন্য কোনো কাজ নির্ধারিত নেই।',
  order: 'অর্ডার',
  customer: 'গ্রাহক',
  item: 'আইটেম',
  qty: 'পরিমাণ',
  batch: 'ব্যাচ',
  planned: 'পরিকল্পিত সময়',
  coWorkers: 'সহকর্মী',
  materialReady: 'উপাদান প্রস্তুত',
  waitingForMaterial: 'উপাদানের অপেক্ষা',
  materialExpected: 'উপাদান আসবে',
  start: 'শুরু করুন',
  pause: 'বিরতি দিন',
  resume: 'আবার শুরু করুন',
  updateQty: 'পরিমাণ আপডেট করুন',
  complete: 'সম্পন্ন করুন',
  reportProblem: 'সমস্যা জানান',
  doneAt: 'সম্পন্ন সময়',
  cancel: 'বাতিল করুন',
  save: 'সংরক্ষণ করুন',
  send: 'পাঠান',
  pauseTitle: 'কাজ বিরতি দিন',
  pauseReasonLabel: 'কারণ',
  pauseReasons: {
    Breakdown: 'মেশিন নষ্ট',
    'No material': 'উপাদান নেই',
    'Tool change': 'টুল পরিবর্তন',
    Break: 'বিরতি',
    'Waiting for operator': 'অপারেটরের অপেক্ষা',
    'Quality check': 'মান পরীক্ষা',
    Other: 'অন্যান্য',
  },
  updateQtyTitle: 'পরিমাণ আপডেট করুন',
  qtyDoneSoFar: 'এখন পর্যন্ত সম্পন্ন পরিমাণ',
  qtyScrapLabel: 'বাতিল (স্ক্র্যাপ) পরিমাণ',
  noteOptional: 'নোট (ঐচ্ছিক)',
  completeTitle: 'ধাপ সম্পন্ন করুন',
  qtyDoneLabel: 'সম্পন্ন পরিমাণ',
  shortWarning: 'পরিকল্পিত পরিমাণের চেয়ে কম। বাকি পরিমাণ খোলা থাকবে।',
  completeShortBtn: 'এই পরিমাণেই সম্পন্ন করুন',
  confirmShortPrompt: '{short} কম পরিমাণ নিয়ে এই ধাপ বন্ধ করবেন?',
  problemTitle: 'সমস্যা রিপোর্ট করুন',
  problemTypeLabel: 'সমস্যার ধরন',
  problemTypes: {
    'Machine breakdown': 'মেশিন নষ্ট',
    'Material missing': 'উপাদান নেই',
    'Quality issue': 'মানের সমস্যা',
    'Need help': 'সাহায্য প্রয়োজন',
  },
  machineStoppedLabel: 'মেশিন বন্ধ আছে',
  networkBanner: 'সংযোগ নেই। আপনার শেষ কাজটি সংরক্ষিত হয়নি।',
  retry: 'আবার চেষ্টা করুন',
  stepCompletedNext: 'ধাপ সম্পন্ন হয়েছে। পরবর্তী: {nextOp} ({machine})।',
  stepCompletedFinal: 'ধাপ সম্পন্ন হয়েছে। চূড়ান্ত ধাপ ডিসপ্যাচের জন্য প্রস্তুত।',
  opStartedToast: 'কাজ শুরু হয়েছে।',
  opPausedToast: 'কাজ বিরতিতে রাখা হয়েছে।',
  opResumedToast: 'কাজ পুনরায় শুরু হয়েছে।',
  qtyUpdatedToast: 'পরিমাণ আপডেট করা হয়েছে।',
  problemSentToast: 'সুপারভাইজার এবং প্ল্যানারের কাছে সমস্যা পাঠানো হয়েছে।',
  previousNotFinished: 'আগের ধাপ এখনো শেষ হয়নি',
  waitingForUnits: '{step} থেকে {n} ইউনিটের অপেক্ষা',
  apiErrors: {
    waiting_for_material: 'উপাদানের অপেক্ষা',
    predecessor_incomplete: 'আগের ধাপ এখনো শেষ হয়নি',
    transfer_lot_waiting: 'আগের ধাপের ট্রান্সফার লট এখনো প্রস্তুত নয়।',
    available_input_exceeded: 'আগের ধাপ থেকে আসা ইউনিটের চেয়ে বেশি পরিমাণ দেওয়া যাবে না।',
    invalid_qty: 'সঠিক পরিমাণ লিখুন।',
    invalid_status: 'বর্তমান অবস্থায় এই কাজ করা যাবে না।',
    forbidden: 'আপনার অনুমতি নেই।',
    version_conflict: 'তথ্য পরিবর্তিত হয়েছে। রিফ্রেশ করে আবার চেষ্টা করুন।',
  },
};

const DICTIONARIES: Record<OperatorLang, Partial<FloorStrings>> = {
  en: EN,
  hi: HI,
  bn: BN,
};

/**
 * Returns translated dictionary with strict key-level fallback to English (T84 / D63).
 */
export function getFloorStrings(lang: OperatorLang | string | null | undefined): FloorStrings {
  const code = (lang === 'hi' || lang === 'bn' ? lang : 'en') as OperatorLang;
  const dict = DICTIONARIES[code];
  if (code === 'en') return EN;
  return {
    ...EN,
    ...dict,
    statuses: { ...EN.statuses, ...(dict.statuses || {}) },
    pauseReasons: { ...EN.pauseReasons, ...(dict.pauseReasons || {}) },
    problemTypes: { ...EN.problemTypes, ...(dict.problemTypes || {}) },
    apiErrors: { ...EN.apiErrors, ...(dict.apiErrors || {}) },
  };
}

export function formatFloorTemplate(template: string, vars: Record<string, string | number>): string {
  let out = template;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

export function translateFloorApiError(
  lang: OperatorLang | string | null | undefined,
  code: string | undefined,
  fallbackMessage: string,
): string {
  const t = getFloorStrings(lang);
  if (code && t.apiErrors[code]) {
    return t.apiErrors[code];
  }
  return fallbackMessage || t.apiErrors.invalid_status;
}
