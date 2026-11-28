package app.nikkisync.mobile.media.live;
import static org.junit.Assert.*;
import androidx.media3.common.util.Size;
import java.util.List;
import org.junit.Test;
public class RotationVideoSupportTest {
 @Test public void checksDisplayedSizeAndRotationRatherThanRawTrackSize(){
  VideoFacts before=new VideoFacts(3840,2160,90,100000,false,false,List.of(0L));
  assertEquals(new Size(3840,2160),RotationVideoSupport.targetSize(before,90));
  assertEquals(new Size(2160,3840),RotationVideoSupport.targetSize(before,180));
 }
 @Test public void skipsUnsupportedAndUnreadableEncodersAndKeepsCompatibleSoftwareAsFallback(){
  var result=RotationVideoSupport.select(List.of("hw-unsupported","sw-compatible","broken","hw-compatible"),
      codec->{
       if(codec.equals("broken"))throw new IllegalArgumentException("OEM report unavailable");
       return codec.endsWith("-compatible");
      },codec->codec.startsWith("hw-"));
  assertEquals(List.of("hw-compatible","sw-compatible"),result);
 }
}
