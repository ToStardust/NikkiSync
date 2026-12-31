package app.nikkisync.mobile;

import android.app.Dialog;
import app.nikkisync.mobile.model.Models.PairedServer;
import app.nikkisync.mobile.net.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowDialog;
import static app.nikkisync.mobile.GalleryScopeIntegrationTest.*;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
public class ConnectionAdviceTest {
    MainActivity activity;
    ConnectionState state;
    @Before public void setup()throws Exception{
        activity=Robolectric.buildActivity(MainActivity.class).get();
        call(activity,"buildUi");
        state=(ConnectionState)get(activity,"connectionState");
        set(activity,"connectionForeground",true);
        pair("A");
    }
    void pair(String id)throws Exception{
        set(activity,"pairedServer",new PairedServer(id,"PC","invalid.local",28080,"cert","","",0));
        state.beginSession();
    }
    Dialog render()throws Exception{
        call(activity,"renderConnectionStatus");
        return ShadowDialog.getLatestDialog();
    }
    Dialog fail()throws Exception{
        state.httpResult(state.session(),false);
        set(activity,"connectionFailure",ConnectionFailure.TIMED_OUT);
        return render();
    }
    @Test public void httpRecoveryClosesOnlyOurDialogAndFlappingDoesNotReopenIt()throws Exception{
        var warning=fail();assertTrue(warning.isShowing());assertSame(warning,fail());
        Dialog other=new Dialog(activity);other.show();
        try{
            state.httpResult(state.session(),true);render();
            assertFalse(warning.isShowing());assertTrue(other.isShowing());
            assertSame(other,fail());
        }finally{other.dismiss();}
    }
    @Test public void realtimeRecoveryAndNewSessionDoNotStackWarnings()throws Exception{
        var warning=fail();
        state.realtimeResult(state.session(),true);render();assertFalse(warning.isShowing());
        pair("A");assertSame(warning,fail());assertFalse(warning.isShowing());
        pair("B");var next=fail();assertNotSame(warning,next);assertTrue(next.isShowing());
        next.dismiss();assertSame(next,fail());assertFalse(next.isShowing());
    }
    @Test public void stopClosesWarningAndNewPairingProblemCanStillBeExplained()throws Exception{
        var warning=fail();activity.onStop();assertFalse(warning.isShowing());
        set(activity,"connectionForeground",true);
        set(activity,"connectionFailure",ConnectionFailure.CERTIFICATE_CHANGED);
        var security=render();assertNotSame(warning,security);assertTrue(security.isShowing());
        security.dismiss();
    }
    @After public void cleanup(){activity.onDestroy();}
}
