import { n as WebPlugin, t as AdmobConsentStatus } from "./index-BbcwC2yG.js";
// node_modules/@capacitor-community/admob/dist/esm/consent/privacy-options-requirement-status.enum.js
/**
*  For more information:
*  https://developers.google.com/admob/unity/reference/namespace/google-mobile-ads/ump/api#privacyoptionsrequirementstatus
*
* */
var PrivacyOptionsRequirementStatus;
(function(PrivacyOptionsRequirementStatus) {
	/**
	* Privacy options entry point is not required.
	*/
	PrivacyOptionsRequirementStatus["NOT_REQUIRED"] = "NOT_REQUIRED";
	/**
	* Privacy options entry point is required.
	*/
	PrivacyOptionsRequirementStatus["REQUIRED"] = "REQUIRED";
	/**
	* Privacy options requirement status is unknown.
	*/
	PrivacyOptionsRequirementStatus["UNKNOWN"] = "UNKNOWN";
})(PrivacyOptionsRequirementStatus || (PrivacyOptionsRequirementStatus = {}));
// node_modules/@capacitor-community/admob/dist/esm/web.js
var AdMobWeb = class extends WebPlugin {
	async initialize() {
		console.log("initialize");
	}
	async requestTrackingAuthorization() {
		console.log("requestTrackingAuthorization");
	}
	async trackingAuthorizationStatus() {
		return { status: "authorized" };
	}
	async requestConsentInfo(options) {
		console.log("requestConsentInfo", options);
		return {
			status: AdmobConsentStatus.REQUIRED,
			isConsentFormAvailable: true,
			canRequestAds: true,
			privacyOptionsRequirementStatus: PrivacyOptionsRequirementStatus.REQUIRED
		};
	}
	async showPrivacyOptionsForm() {
		console.log("showPrivacyOptionsForm");
	}
	async showConsentForm() {
		console.log("showConsentForm");
		return {
			status: AdmobConsentStatus.REQUIRED,
			canRequestAds: true,
			privacyOptionsRequirementStatus: PrivacyOptionsRequirementStatus.REQUIRED
		};
	}
	async resetConsentInfo() {
		console.log("resetConsentInfo");
	}
	async setApplicationMuted(options) {
		console.log("setApplicationMuted", options);
	}
	async setApplicationVolume(options) {
		console.log("setApplicationVolume", options);
	}
	async showBanner(options) {
		console.log("showBanner", options);
	}
	async hideBanner() {
		console.log("hideBanner");
	}
	async resumeBanner() {
		console.log("resumeBanner");
	}
	async removeBanner() {
		console.log("removeBanner");
	}
	async prepareInterstitial(options) {
		console.log("prepareInterstitial", options);
		return { adUnitId: options.adId };
	}
	async showInterstitial() {
		console.log("showInterstitial");
	}
	async prepareRewardVideoAd(options) {
		console.log(options);
		return { adUnitId: options.adId };
	}
	async showRewardVideoAd() {
		return {
			type: "",
			amount: 0
		};
	}
	async prepareRewardInterstitialAd(options) {
		console.log(options);
		return { adUnitId: options.adId };
	}
	async showRewardInterstitialAd() {
		return {
			type: "",
			amount: 0
		};
	}
};
export { AdMobWeb };
