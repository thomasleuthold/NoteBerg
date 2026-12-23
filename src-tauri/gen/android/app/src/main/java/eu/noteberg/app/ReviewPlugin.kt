package eu.noteberg.app

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * Google Play listing: the "Rate this app" button in Settings and the occasional
 * rating request (appRating.js).
 *
 * Commands:
 *   openStoreListing() — opens the Play Store app on this app's page, falling back
 *                         to the web URL on a device without the Play Store app.
 *   getInstallSource() — { installer: String? }, the package that installed this
 *                         app: "com.android.vending" for Google Play, null for an
 *                         APK side-loaded from the GitHub release (or adb). Only a
 *                         Play install can be rated, so the JS side asks nothing
 *                         of anyone else.
 *
 * There is deliberately no Play In-App Review flow: its sheet is quota-limited and
 * silently does nothing once the quota is spent, which is wrong behind a button the
 * user pressed on purpose, and Google's guidelines forbid explaining or asking
 * anything before it — which the rating request does.
 */
@TauriPlugin
class ReviewPlugin(private val activity: android.app.Activity) : Plugin(activity) {

    @Command
    fun openStoreListing(invoke: Invoke) {
        val pkg = activity.packageName
        val market = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$pkg"))
            // Only Google Play: other stores handle market:// too, and do not have the app
            .setPackage("com.android.vending")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            activity.startActivity(market)
        } catch (e: ActivityNotFoundException) {
            val web = Intent(
                Intent.ACTION_VIEW,
                Uri.parse("https://play.google.com/store/apps/details?id=$pkg"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                activity.startActivity(web)
            } catch (e2: ActivityNotFoundException) {
                invoke.reject("No app can open the store page", "NO_HANDLER")
                return
            }
        }
        invoke.resolve()
    }

    @Command
    fun getInstallSource(invoke: Invoke) {
        val pkg = activity.packageName
        val installer = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                activity.packageManager.getInstallSourceInfo(pkg).installingPackageName
            } else {
                @Suppress("DEPRECATION")
                activity.packageManager.getInstallerPackageName(pkg)
            }
        } catch (e: Exception) {
            null
        }
        val result = JSObject()
        result.put("installer", installer)
        invoke.resolve(result)
    }
}
